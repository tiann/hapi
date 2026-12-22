package app.hapi.companion.ui.components

import coil.ImageLoader
import coil.decode.DecodeResult
import coil.decode.Decoder
import coil.decode.ImageSource
import coil.decode.SvgDecoder
import coil.fetch.SourceResult
import coil.request.Options
import coil.size.Dimension
import coil.size.Scale
import coil.size.Size
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.zip.GZIPInputStream
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlinx.coroutines.runInterruptible
import okio.Buffer
import okio.BufferedSource

/**
 * Bounded Coil [Decoder] for SVG documents wrapping Coil's [SvgDecoder] so
 * untrusted or unbounded SVG inputs cannot OOM or exhaust memory/CPU.
 *
 * Defenses:
 * 1. Caps both raw and gzip-decompressed input size at [maxInputBytes]
 *    (default 10 MiB, matching web and `SessionImageFetcher`).
 * 2. Rejects XML `<!ENTITY` declarations before `<svg`, preventing AndroidSVG
 *    from falling back to SAX entity expansion (Billion Laughs).
 * 3. Bounds target rasterization size to finite dimensions (`<= maxDimensionPx`
 *    per axis, `<= maxPixelCount` total) and forces [Scale.FIT] so neither
 *    [Dimension.Undefined] (e.g. `AsyncImage(fillMaxWidth())` inside a
 *    vertically scrollable `Column`, where raw `SvgDecoder` turns
 *    `Dimension.Undefined` into `Float.MAX_VALUE.roundToInt() == Int.MAX_VALUE`)
 *    nor extreme aspect ratios / `Size.ORIGINAL` / `Scale.FILL` can allocate an
 *    oversized bitmap.
 * 4. Tolerates a UTF-8 BOM and leading whitespace when byte-sniffing raw
 *    `ByteArray` inputs that carry no MIME type.
 */
class BoundedSvgDecoder(
    private val source: ImageSource,
    private val options: Options,
    private val useViewBoundsAsIntrinsicSize: Boolean = true,
    private val maxInputBytes: Int = DEFAULT_MAX_INPUT_BYTES,
    private val maxDimensionPx: Int = DEFAULT_MAX_DIMENSION_PX,
    private val maxPixelCount: Long = DEFAULT_MAX_PIXEL_COUNT,
    private val undefinedDimensionPx: Int = DEFAULT_UNDEFINED_DIMENSION_PX,
) : Decoder {

    override suspend fun decode(): DecodeResult {
        val xmlBytes = runInterruptible {
            source.use { imageSource ->
                readBoundedSvgBytes(imageSource.source(), maxInputBytes)
            }
        }
        val boundedSize = boundedTargetSize(
            requested = options.size,
            maxDimensionPx = maxDimensionPx,
            maxPixelCount = maxPixelCount,
            undefinedFallbackPx = undefinedDimensionPx,
        )
        val boundedOptions = options.copy(
            size = boundedSize,
            scale = Scale.FIT,
        )
        val boundedSource = ImageSource(
            source = Buffer().write(xmlBytes),
            context = options.context,
        )
        return SvgDecoder(
            source = boundedSource,
            options = boundedOptions,
            useViewBoundsAsIntrinsicSize = useViewBoundsAsIntrinsicSize,
        ).decode()
    }

    class Factory(
        val useViewBoundsAsIntrinsicSize: Boolean = true,
        val maxInputBytes: Int = DEFAULT_MAX_INPUT_BYTES,
        val maxDimensionPx: Int = DEFAULT_MAX_DIMENSION_PX,
        val maxPixelCount: Long = DEFAULT_MAX_PIXEL_COUNT,
        val undefinedDimensionPx: Int = DEFAULT_UNDEFINED_DIMENSION_PX,
    ) : Decoder.Factory {

        override fun create(
            result: SourceResult,
            options: Options,
            imageLoader: ImageLoader,
        ): Decoder? {
            if (!isApplicable(result)) return null
            return BoundedSvgDecoder(
                source = result.source,
                options = options,
                useViewBoundsAsIntrinsicSize = useViewBoundsAsIntrinsicSize,
                maxInputBytes = maxInputBytes,
                maxDimensionPx = maxDimensionPx,
                maxPixelCount = maxPixelCount,
                undefinedDimensionPx = undefinedDimensionPx,
            )
        }

        private fun isApplicable(result: SourceResult): Boolean {
            if (result.mimeType.equals(MIME_TYPE_SVG, ignoreCase = true)) return true
            return looksLikeSvg(result.source.source().peek())
        }

        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is Factory) return false
            return useViewBoundsAsIntrinsicSize == other.useViewBoundsAsIntrinsicSize &&
                maxInputBytes == other.maxInputBytes &&
                maxDimensionPx == other.maxDimensionPx &&
                maxPixelCount == other.maxPixelCount &&
                undefinedDimensionPx == other.undefinedDimensionPx
        }

        override fun hashCode(): Int {
            var result = useViewBoundsAsIntrinsicSize.hashCode()
            result = 31 * result + maxInputBytes
            result = 31 * result + maxDimensionPx
            result = 31 * result + maxPixelCount.hashCode()
            result = 31 * result + undefinedDimensionPx
            return result
        }
    }

    companion object {
        private const val MIME_TYPE_SVG = "image/svg+xml"
        private const val SNIFF_LEADING_WHITESPACE_LIMIT = 256
        private const val SNIFF_LOOKAHEAD_BYTES = 4096
        private const val COPY_BUFFER_SIZE = 8192

        /** 10 MiB input ceiling (raw and decompressed), matching web + `SessionImageFetcher`. */
        const val DEFAULT_MAX_INPUT_BYTES: Int = 10 * 1024 * 1024

        /** Maximum rasterized dimension on either axis (GPU texture safe). */
        const val DEFAULT_MAX_DIMENSION_PX: Int = 4096

        /** Maximum total pixels per decoded SVG bitmap (2048×2048 ≈ 16 MiB ARGB_8888). */
        const val DEFAULT_MAX_PIXEL_COUNT: Long = 4_194_304L

        /** Finite fallback substituted for `Dimension.Undefined` axes. */
        const val DEFAULT_UNDEFINED_DIMENSION_PX: Int = 2048

        internal fun boundedTargetSize(
            requested: Size,
            maxDimensionPx: Int = DEFAULT_MAX_DIMENSION_PX,
            maxPixelCount: Long = DEFAULT_MAX_PIXEL_COUNT,
            undefinedFallbackPx: Int = DEFAULT_UNDEFINED_DIMENSION_PX,
        ): Size {
            val safeMaxDim = maxDimensionPx.coerceAtLeast(1)
            val safeMaxPixels = maxPixelCount.coerceAtLeast(1L)
            val safeFallback = undefinedFallbackPx.coerceIn(1, safeMaxDim)

            val rawW = when (val w = requested.width) {
                is Dimension.Pixels -> w.px.coerceAtLeast(1)
                Dimension.Undefined -> safeFallback
            }
            val rawH = when (val h = requested.height) {
                is Dimension.Pixels -> h.px.coerceAtLeast(1)
                Dimension.Undefined -> safeFallback
            }

            var scale = 1.0
            val maxAxis = maxOf(rawW, rawH)
            if (maxAxis > safeMaxDim) {
                scale = minOf(scale, safeMaxDim.toDouble() / maxAxis)
            }
            val scaledPixels = (rawW.toDouble() * scale) * (rawH.toDouble() * scale)
            if (scaledPixels > safeMaxPixels) {
                scale *= sqrt(safeMaxPixels.toDouble() / scaledPixels)
            }

            val boundedW = (rawW * scale).roundToInt().coerceIn(1, safeMaxDim)
            val boundedH = (rawH * scale).roundToInt().coerceIn(1, safeMaxDim)
            return Size(Dimension.Pixels(boundedW), Dimension.Pixels(boundedH))
        }

        internal fun looksLikeSvg(peek: BufferedSource): Boolean {
            val probe = ByteArray(SNIFF_LOOKAHEAD_BYTES)
            var len = 0
            while (len < probe.size) {
                val read = peek.read(probe, len, probe.size - len)
                if (read <= 0) break
                len += read
            }
            return looksLikeSvgBytes(probe, len)
        }

        internal fun looksLikeSvgBytes(bytes: ByteArray, length: Int = bytes.size): Boolean {
            if (length <= 0) return false
            var offset = if (hasUtf8Bom(bytes, length)) 3 else 0
            val wsLimit = minOf(length, offset + SNIFF_LEADING_WHITESPACE_LIMIT)
            while (offset < wsLimit && isAsciiWhitespace(bytes[offset])) {
                offset++
            }
            if (offset >= length || bytes[offset] != '<'.code.toByte()) return false
            return findAsciiIgnoreCase(bytes, "<svg", startIndex = offset, endExclusive = length) >= 0
        }

        internal fun readBoundedSvgBytes(source: BufferedSource, maxInputBytes: Int): ByteArray {
            val raw = readUpToLimit(source.inputStream(), maxInputBytes, "SVG input")
            val uncompressed = if (isGzip(raw)) {
                GZIPInputStream(ByteArrayInputStream(raw)).use { gzip ->
                    readUpToLimit(gzip, maxInputBytes, "Decompressed SVG")
                }
            } else {
                raw
            }
            val xmlBytes = if (hasUtf8Bom(uncompressed, uncompressed.size)) {
                uncompressed.copyOfRange(3, uncompressed.size)
            } else {
                uncompressed
            }
            if (xmlBytes.isEmpty()) {
                throw IOException("SVG input is empty")
            }
            rejectEntityDeclarations(xmlBytes)
            return xmlBytes
        }

        internal fun rejectEntityDeclarations(xmlBytes: ByteArray) {
            val svgRoot = findAsciiIgnoreCase(xmlBytes, "<svg", startIndex = 0, endExclusive = xmlBytes.size)
            val prologEnd = if (svgRoot >= 0) svgRoot else xmlBytes.size
            if (findAsciiIgnoreCase(xmlBytes, "<!entity", startIndex = 0, endExclusive = prologEnd) >= 0) {
                throw IllegalArgumentException("SVG XML entity declarations are not supported")
            }
        }

        private fun readUpToLimit(stream: java.io.InputStream, maxBytes: Int, label: String): ByteArray {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(COPY_BUFFER_SIZE)
            var total = 0
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) {
                    throw IOException("$label exceeds $maxBytes bytes")
                }
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }

        private fun isGzip(bytes: ByteArray): Boolean =
            bytes.size >= 2 && bytes[0] == 0x1f.toByte() && bytes[1] == 0x8b.toByte()

        private fun hasUtf8Bom(bytes: ByteArray, length: Int): Boolean =
            length >= 3 &&
                bytes[0] == 0xef.toByte() &&
                bytes[1] == 0xbb.toByte() &&
                bytes[2] == 0xbf.toByte()

        private fun isAsciiWhitespace(b: Byte): Boolean =
            b == ' '.code.toByte() ||
                b == '\t'.code.toByte() ||
                b == '\r'.code.toByte() ||
                b == '\n'.code.toByte()

        private fun findAsciiIgnoreCase(
            haystack: ByteArray,
            needleLower: String,
            startIndex: Int,
            endExclusive: Int,
        ): Int {
            val needleLen = needleLower.length
            if (needleLen == 0) return startIndex
            val lastStart = endExclusive - needleLen
            if (lastStart < startIndex) return -1
            for (i in startIndex..lastStart) {
                var match = true
                for (j in 0 until needleLen) {
                    val b = haystack[i + j].toInt() and 0xff
                    val lowered = if (b in 'A'.code..'Z'.code) b + 32 else b
                    if (lowered != needleLower[j].code) {
                        match = false
                        break
                    }
                }
                if (match) return i
            }
            return -1
        }
    }
}
