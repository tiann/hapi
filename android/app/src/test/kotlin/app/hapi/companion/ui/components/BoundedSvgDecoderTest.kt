package app.hapi.companion.ui.components

import android.app.Application
import android.content.Context
import android.graphics.drawable.BitmapDrawable
import androidx.test.core.app.ApplicationProvider
import coil.ImageLoader
import coil.decode.DataSource
import coil.decode.ImageSource
import coil.fetch.SourceResult
import coil.request.Options
import coil.size.Dimension
import coil.size.Scale
import coil.size.Size
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.zip.GZIPOutputStream
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okio.Buffer
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Safety and decoding tests for [BoundedSvgDecoder]: bounded target sizing,
 * Dimension.Undefined OOM protection (scrollable `FileViewerScreen`), extreme
 * aspect ratios, huge viewBoxes, malformed XML, XML entity-expansion bombs,
 * oversized raw and gzip-compressed payloads, and BOM/whitespace byte sniffing.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class BoundedSvgDecoderTest {

    private val context: Context = ApplicationProvider.getApplicationContext()
    private val imageLoader: ImageLoader = ImageLoader.Builder(context).build()

    private fun sourceResult(bytes: ByteArray, mimeType: String? = null): SourceResult =
        SourceResult(
            source = ImageSource(Buffer().write(bytes), context),
            mimeType = mimeType,
            dataSource = DataSource.MEMORY,
        )

    private fun gzip(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(bytes) }
        return out.toByteArray()
    }

    @Test
    fun `boundedTargetSize replaces Undefined axes and caps both dimension and total pixels`() {
        // FileViewerScreen inside verticalScroll: finite width, Undefined height.
        val scrollSize = BoundedSvgDecoder.boundedTargetSize(
            requested = Size(Dimension.Pixels(1080), Dimension.Undefined),
        )
        assertEquals(Size(Dimension.Pixels(1080), Dimension.Pixels(2048)), scrollSize)

        // Size.ORIGINAL (both Undefined) becomes finite.
        val originalSize = BoundedSvgDecoder.boundedTargetSize(requested = Size.ORIGINAL)
        assertEquals(Size(Dimension.Pixels(2048), Dimension.Pixels(2048)), originalSize)

        // Huge explicit request scales down proportionally within both caps.
        val hugeSize = BoundedSvgDecoder.boundedTargetSize(
            requested = Size(Dimension.Pixels(10_000), Dimension.Pixels(5_000)),
        )
        val w = (hugeSize.width as Dimension.Pixels).px
        val h = (hugeSize.height as Dimension.Pixels).px
        assertTrue(w <= BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(h <= BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(w.toLong() * h.toLong() <= BoundedSvgDecoder.DEFAULT_MAX_PIXEL_COUNT)
        // 2:1 aspect preserved within rounding.
        assertEquals(2.0, w.toDouble() / h.toDouble(), 0.02)
    }

    @Test
    fun `valid svg with viewBox decodes cleanly at requested aspect ratio`() = runBlocking {
        val svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="red"/></svg>"""
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(400), Dimension.Pixels(400)), scale = Scale.FIT)
        val decoder = factory.create(sourceResult(svg.toByteArray()), options, imageLoader)
        assertNotNull(decoder)

        val result = assertNotNull(decoder.decode())
        val bitmap = (result.drawable as BitmapDrawable).bitmap
        assertEquals(400, bitmap.width)
        assertEquals(200, bitmap.height)
    }

    @Test
    fun `dimensionless svg under Undefined height stays bounded instead of Int MAX_VALUE OOM`() = runBlocking {
        // Exact FileViewerScreen verticalScroll() scenario: finite width + Undefined height.
        // Raw Coil SvgDecoder maps Dimension.Undefined (Scale.FIT) to Float.MAX_VALUE -> Int.MAX_VALUE OOM.
        val svg = """<svg xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="40" fill="blue"/></svg>"""
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(
            context = context,
            size = Size(Dimension.Pixels(1080), Dimension.Undefined),
            scale = Scale.FIT,
        )
        val decoder = assertNotNull(factory.create(sourceResult(svg.toByteArray()), options, imageLoader))

        val bitmap = (assertNotNull(decoder.decode()).drawable as BitmapDrawable).bitmap
        assertTrue(bitmap.width in 1..BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(bitmap.height in 1..BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(bitmap.width.toLong() * bitmap.height.toLong() <= BoundedSvgDecoder.DEFAULT_MAX_PIXEL_COUNT)
    }

    @Test
    fun `extreme tall aspect ratio svg under Undefined height and Scale FILL stays bounded`() = runBlocking {
        val svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10000"><rect width="10" height="10000" fill="green"/></svg>"""
        val factory = BoundedSvgDecoder.Factory()

        val scrollOptions = Options(
            context = context,
            size = Size(Dimension.Pixels(1080), Dimension.Undefined),
            scale = Scale.FIT,
        )
        val scrollDecoder = assertNotNull(factory.create(sourceResult(svg.toByteArray()), scrollOptions, imageLoader))
        val scrollBitmap = (assertNotNull(scrollDecoder.decode()).drawable as BitmapDrawable).bitmap
        assertTrue(scrollBitmap.width in 1..BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(scrollBitmap.height in 1..BoundedSvgDecoder.DEFAULT_MAX_DIMENSION_PX)
        assertTrue(scrollBitmap.width.toLong() * scrollBitmap.height.toLong() <= BoundedSvgDecoder.DEFAULT_MAX_PIXEL_COUNT)

        // Thumbnail crop (Scale.FILL) would otherwise blow up 10:10000 into 120x120000.
        val fillOptions = Options(
            context = context,
            size = Size(Dimension.Pixels(200), Dimension.Pixels(200)),
            scale = Scale.FILL,
        )
        val fillSvg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 1000"><rect width="10" height="1000" fill="green"/></svg>"""
        val fillDecoder = assertNotNull(factory.create(sourceResult(fillSvg.toByteArray()), fillOptions, imageLoader))
        val fillBitmap = (assertNotNull(fillDecoder.decode()).drawable as BitmapDrawable).bitmap
        assertTrue(fillBitmap.width <= 200)
        assertTrue(fillBitmap.height <= 200)
    }

    @Test
    fun `huge viewBox svg under Size ORIGINAL decodes within bounded cap`() = runBlocking {
        val svg = """<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000" viewBox="0 0 100000 100000"><rect width="100000" height="100000" fill="black"/></svg>"""
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size.ORIGINAL, scale = Scale.FIT)
        val decoder = assertNotNull(factory.create(sourceResult(svg.toByteArray()), options, imageLoader))

        val bitmap = (assertNotNull(decoder.decode()).drawable as BitmapDrawable).bitmap
        assertTrue(bitmap.width <= BoundedSvgDecoder.DEFAULT_UNDEFINED_DIMENSION_PX)
        assertTrue(bitmap.height <= BoundedSvgDecoder.DEFAULT_UNDEFINED_DIMENSION_PX)
        assertTrue(bitmap.width.toLong() * bitmap.height.toLong() <= BoundedSvgDecoder.DEFAULT_MAX_PIXEL_COUNT)
    }

    @Test
    fun `malformed svg throws cleanly instead of crashing`(): Unit = runBlocking {
        val malformed = """<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" """
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(200), Dimension.Pixels(200)), scale = Scale.FIT)
        val decoder = assertNotNull(factory.create(sourceResult(malformed.toByteArray()), options, imageLoader))

        assertFailsWith<Exception> {
            decoder.decode()
        }
    }

    @Test
    fun `xml entity declaration bomb is rejected before parsing`(): Unit = runBlocking {
        val bomb = """
            <?xml version="1.0"?>
            <!DOCTYPE svg [
              <!ENTITY a "aaaaaaaaaaaaaaaaaaaa">
              <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">
            ]>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text>&b;</text></svg>
        """.trimIndent()
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(200), Dimension.Pixels(200)), scale = Scale.FIT)
        val decoder = assertNotNull(factory.create(sourceResult(bomb.toByteArray(), mimeType = "image/svg+xml"), options, imageLoader))

        assertFailsWith<IllegalArgumentException> {
            decoder.decode()
        }
    }

    @Test
    fun `standard doctype without entity declarations still decodes`() = runBlocking {
        val svg = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="20" fill="red"/></svg>
        """.trimIndent()
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(128), Dimension.Pixels(128)), scale = Scale.FIT)
        val decoder = assertNotNull(factory.create(sourceResult(svg.toByteArray()), options, imageLoader))

        val bitmap = (assertNotNull(decoder.decode()).drawable as BitmapDrawable).bitmap
        assertEquals(128, bitmap.width)
        assertEquals(128, bitmap.height)
    }

    @Test
    fun `oversized raw svg and gzip bomb are rejected by maxInputBytes`(): Unit = runBlocking {
        val factory = BoundedSvgDecoder.Factory(maxInputBytes = 256)
        val options = Options(context = context, size = Size(Dimension.Pixels(128), Dimension.Pixels(128)), scale = Scale.FIT)

        val largeSvg = ("<svg xmlns=\"http://www.w3.org/2000/svg\">" + " ".repeat(400) + "</svg>").toByteArray()
        val rawDecoder = assertNotNull(factory.create(sourceResult(largeSvg), options, imageLoader))
        assertFailsWith<IOException> {
            rawDecoder.decode()
        }

        // Compressed bytes are well under 256 bytes, but decompressed bytes exceed 256 bytes.
        val hugeRepetitiveSvg = ("<svg xmlns=\"http://www.w3.org/2000/svg\">" + "<!-- aaaaaaaaaa -->".repeat(200) + "</svg>").toByteArray()
        val gzBytes = gzip(hugeRepetitiveSvg)
        assertTrue(gzBytes.size < 256, "compressed bomb fixture should be smaller than cap")
        val gzDecoder = assertNotNull(factory.create(sourceResult(gzBytes, mimeType = "image/svg+xml"), options, imageLoader))
        assertFailsWith<IOException> {
            gzDecoder.decode()
        }
    }

    @Test
    fun `utf8 bom and leading whitespace svg sniffs and decodes without mime type`() = runBlocking {
        val bom = byteArrayOf(0xef.toByte(), 0xbb.toByte(), 0xbf.toByte())
        val body = "\n  \t<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 50 50\"><rect width=\"50\" height=\"50\" fill=\"blue\"/></svg>".toByteArray()
        val payload = bom + body

        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(100), Dimension.Pixels(100)), scale = Scale.FIT)
        val decoder = assertNotNull(factory.create(sourceResult(payload, mimeType = null), options, imageLoader))

        val bitmap = (assertNotNull(decoder.decode()).drawable as BitmapDrawable).bitmap
        assertEquals(100, bitmap.width)
        assertEquals(100, bitmap.height)
    }

    @Test
    fun `non-svg bytes return null from factory without consuming the source`() {
        val pngHeader = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
        val factory = BoundedSvgDecoder.Factory()
        val options = Options(context = context, size = Size(Dimension.Pixels(100), Dimension.Pixels(100)), scale = Scale.FIT)

        val result = sourceResult(pngHeader, mimeType = null)
        assertNull(factory.create(result, options, imageLoader))
        // Source must still be intact for downstream BitmapFactoryDecoder.
        assertTrue(result.source.source().readByteArray().contentEquals(pngHeader))
        assertFalse(BoundedSvgDecoder.looksLikeSvgBytes("plain text <svg".toByteArray()))
    }
}
