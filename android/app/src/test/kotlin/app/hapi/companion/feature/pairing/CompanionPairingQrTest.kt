package app.hapi.companion.feature.pairing

import com.google.zxing.Binarizer
import com.google.zxing.BinaryBitmap
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.common.BitArray
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6k: the pairing QR is encoded with the scanner's own zxing core at the
 * web's settings (`errorCorrectionLevel: 'M'`, `margin: 2`, `scale: 6`), and
 * degrades to level `L` — never silently losing the token — when the access
 * token is too long for `M`. Everything here is pure JVM: the grid is read
 * back with the reader the scanner uses, so "the QR holds the link" is a
 * decoded fact, not a pixel count.
 */
class CompanionPairingQrTest {

    private val hub = "https://hub.example:8443"
    private val token = "abc123:default"

    private fun link(code: String = token) = CompanionPairingLink.build(hub, code)

    @Test
    fun `a normal pairing link is level M at the web's module scale and quiet zone`() {
        val qr = assertNotNull(CompanionPairingQrEncoder.encode(link()))
        assertEquals(ErrorCorrectionLevel.M, qr.errorCorrection)
        assertFalse(qr.downgraded)
        // A grid is 21 modules for version 1 and 4 more per version, and the version is that arithmetic read back.
        assertEquals((qr.modules - 17) / 4, qr.version)
        assertTrue(qr.version in 1..40, "version ${qr.version}")
        assertTrue(qr.modules >= 21 && (qr.modules - 21) % 4 == 0, "${qr.modules} modules")
        assertEquals(qr.modules + 2 * CompanionPairingQr.QUIET_ZONE_MODULES, qr.totalModules)
        assertEquals(qr.totalModules * CompanionPairingQr.MODULE_SCALE_PX, qr.sizePx)
        assertEquals(2, CompanionPairingQr.QUIET_ZONE_MODULES)
        assertEquals(6, CompanionPairingQr.MODULE_SCALE_PX)
    }

    @Test
    fun `the grid decodes back to the exact link the web builds`() {
        val deepLink = link()
        val qr = assertNotNull(CompanionPairingQrEncoder.encode(deepLink))
        assertEquals(deepLink, decode(qr))
    }

    @Test
    fun `a longer token grows the grid but keeps level M`() {
        val short = assertNotNull(CompanionPairingQrEncoder.encode(link()))
        val long = assertNotNull(CompanionPairingQrEncoder.encode(link("t".repeat(120))))
        assertEquals(ErrorCorrectionLevel.M, long.errorCorrection)
        assertTrue(long.modules > short.modules, "${long.modules} should exceed ${short.modules}")
        assertEquals((long.modules - 17) / 4, long.version)
        assertEquals(long.totalModules * CompanionPairingQr.MODULE_SCALE_PX, long.sizePx)
    }

    @Test
    fun `a token past level M's capacity degrades to L instead of failing`() {
        // Version 40 byte mode holds 2331 bytes at M and 2953 at L, so 2500 characters only fits the weaker level.
        val hugeToken = "k".repeat(2_500)
        val huge = assertNotNull(CompanionPairingQrEncoder.encode(link(hugeToken)))
        assertEquals(ErrorCorrectionLevel.L, huge.errorCorrection)
        assertTrue(huge.downgraded)
        assertTrue(huge.version >= 30, "a 2500-character token needs a large grid, got v${huge.version}")
        // And the degraded grid still reads back as the same link.
        assertEquals(link(hugeToken), decode(huge))
    }

    @Test
    fun `a payload past even level L has no QR and the link text stays the way to pair`() {
        assertNull(CompanionPairingQrEncoder.encode(link("z".repeat(4_000))))
    }

    @Test
    fun `blank payloads encode nothing`() {
        assertNull(CompanionPairingQrEncoder.encode(""))
        assertNull(CompanionPairingQrEncoder.encode("   "))
    }

    @Test
    fun `the preferred level is the web's M and the degradation is L`() {
        assertEquals(listOf(ErrorCorrectionLevel.M, ErrorCorrectionLevel.L), CompanionPairingQrEncoder.LEVELS)
    }

    // ------------------------------------------------------------------ reader --

    /** Reads [qr] the way the app's scanner would: a luminance bitmap with the quiet zone the card draws. */
    private fun decode(qr: CompanionPairingQr): String? {
        val quiet = qr.quietZone
        val source = BitMatrix(qr.totalModules, qr.totalModules)
        for (y in 0 until qr.modules) {
            for (x in 0 until qr.modules) {
                if (qr.matrix.get(x, y)) source.set(x + quiet, y + quiet)
            }
        }
        return MultiFormatReader().decode(BinaryBitmap(MatrixBinarizer(source)))?.text
    }

    /** A [Binarizer] over a module grid: black modules are 0, light ones 255. */
    private class MatrixBinarizer(private val bits: BitMatrix) : Binarizer(MatrixLuminance(bits)) {
        override fun getBlackRow(y: Int, row: BitArray?): BitArray = BitArray(bits.width).also { out ->
            for (x in 0 until bits.width) if (bits.get(x, y)) out.set(x)
        }

        override fun getBlackMatrix(): BitMatrix = bits

        override fun createBinarizer(source: LuminanceSource): Binarizer = MatrixBinarizer(bits)
    }

    private class MatrixLuminance(private val bits: BitMatrix) : LuminanceSource(bits.width, bits.height) {
        private fun value(x: Int, y: Int): Byte = if (bits.get(x, y)) 0 else 0xFF.toByte()

        override fun getRow(y: Int, row: ByteArray?): ByteArray {
            val out = row?.takeIf { it.size >= bits.width } ?: ByteArray(bits.width)
            for (x in 0 until bits.width) out[x] = value(x, y)
            return out
        }

        override fun getMatrix(): ByteArray = ByteArray(bits.width * bits.height).also { out ->
            for (y in 0 until bits.height) {
                for (x in 0 until bits.width) out[y * bits.width + x] = value(x, y)
            }
        }
    }
}
