package app.hapi.companion.feature.chat.blocks

import app.hapi.companion.R
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6s — generated media (C): the five failure buckets the card words itself,
 * the retry that rebuilds its attempt key, the magnification of a tiny
 * picture, and the height budget image / video / gate share.
 *
 * Everything here is plain Kotlin over the helpers the card calls, so the
 * wiring is pinned without a device.
 */
class GeneratedMediaP6sTest {

    // ---------------------------------------------------- failure wording --

    @Test
    fun aTimeoutIsItsOwnBucket() {
        assertEquals(GeneratedMediaFailure.TIMEOUT, generatedMediaFailure(SocketTimeoutException("timeout")))
        assertEquals(GeneratedMediaFailure.TIMEOUT, generatedMediaFailure(InterruptedIOException("timeout")))
        assertEquals(GeneratedMediaFailure.TIMEOUT, generatedMediaFailure(IOException("Request timed out")))
        assertEquals(GeneratedMediaFailure.TIMEOUT, generatedMediaFailure(IOException("read timeout")))
    }

    @Test
    fun theHubsBusyAndGatewayAnswersAreTheirOwnBuckets() {
        assertEquals(GeneratedMediaFailure.UNAVAILABLE, generatedMediaFailure(IOException("HTTP 503")))
        assertEquals(GeneratedMediaFailure.GATEWAY_TIMEOUT, generatedMediaFailure(IOException("HTTP 504")))
    }

    @Test
    fun anyOtherNetworkFailureIsTheNetworkBucket() {
        assertEquals(GeneratedMediaFailure.NETWORK, generatedMediaFailure(UnknownHostException("berry.ucyy.cn")))
        assertEquals(GeneratedMediaFailure.NETWORK, generatedMediaFailure(IOException("connection reset")))
    }

    @Test
    fun anythingElseIsGeneric() {
        assertEquals(GeneratedMediaFailure.GENERIC, generatedMediaFailure(null))
        assertEquals(GeneratedMediaFailure.GENERIC, generatedMediaFailure(IllegalStateException("decode")))
        // A plain 404 keeps the generic wording: no bucket of its own, no raw code.
        assertEquals(GeneratedMediaFailure.GENERIC, generatedMediaFailure(IOException("HTTP 404")))
    }

    @Test
    fun theGenericBucketKeepsTheLoadersOwnDetail() {
        // The card still says "HTTP 404" for a status it has no bucket for: the
        // web reports it verbatim, and the specimen cards pin that line.
        assertEquals("HTTP 404", generatedMediaDetail(IOException("HTTP 404")))
        assertEquals("connection reset", generatedMediaDetail(IOException("connection reset")))
        assertNull(generatedMediaDetail(null))
        assertNull(generatedMediaDetail(IllegalStateException("decode")))
    }

    @Test
    fun aStatusInTheMessageIsReadBackOut() {
        assertEquals(503, generatedMediaHttpStatus(IOException("HTTP 503")))
        assertEquals(504, generatedMediaHttpStatus(IOException("upstream said HTTP 504")))
        assertNull(generatedMediaHttpStatus(IOException("connection reset")))
        assertNull(generatedMediaHttpStatus(null))
    }

    @Test
    fun everyBucketHasItsOwnLocalizedWording() {
        val resources = GeneratedMediaFailure.entries.map { it.messageRes }
        assertEquals(resources.size, resources.distinct().size, "two buckets share one string")
        assertEquals(R.string.media_error_timeout, GeneratedMediaFailure.TIMEOUT.messageRes)
        assertEquals(R.string.media_error_unavailable, GeneratedMediaFailure.UNAVAILABLE.messageRes)
        assertEquals(R.string.media_error_gateway_timeout, GeneratedMediaFailure.GATEWAY_TIMEOUT.messageRes)
        assertEquals(R.string.media_error_network, GeneratedMediaFailure.NETWORK.messageRes)
        assertEquals(R.string.media_load_failed, GeneratedMediaFailure.GENERIC.messageRes)
    }

    // ------------------------------------------------------------ retry --

    @Test
    fun aRetryIsANewAttemptKey() {
        val failed = generatedMediaAttemptKey("gen-1", 0)
        val retried = generatedMediaAttemptKey("gen-1", nextGeneratedMediaRetryNonce(0))
        assertTrue(failed != retried, "the retry must not reuse the failed attempt's key")
        assertEquals("gen-1#0", failed)
        assertEquals("gen-1#1", retried)
        assertEquals(2, nextGeneratedMediaRetryNonce(1))
        // Two blocks never collide, even at the same nonce.
        assertTrue(generatedMediaAttemptKey("gen-1", 3) != generatedMediaAttemptKey("gen-2", 3))
    }

    // ------------------------------------------------------- tiny pictures --

    @Test
    fun aTinyPictureGrowsToTheMinimumEdge() {
        // 8×8 physical px on a 2× screen is 4 dp: far below the 64 dp floor.
        val size = generatedImageDisplaySize(8, 8, density = 2f)
        assertEquals(64f, size!!.widthDp, 0.01f)
        assertEquals(64f, size.heightDp, 0.01f)
    }

    @Test
    fun theMagnificationIsCappedAtSixteenTimes() {
        // 2 px on a 3× screen is 0.67 dp: 16× still lands short of 64 dp.
        val size = generatedImageDisplaySize(2, 2, density = 3f)!!
        assertEquals(2f / 3f * 16f, size.widthDp, 0.01f)
        assertTrue(size.widthDp < GENERATED_MEDIA_MIN_EDGE_DP)
    }

    @Test
    fun theAspectRatioSurvivesTheMagnification() {
        val size = generatedImageDisplaySize(10, 5, density = 1f)!!
        assertEquals(2f, size.widthDp / size.heightDp, 0.001f)
        assertEquals(64f, size.widthDp, 0.01f)
        assertEquals(32f, size.heightDp, 0.01f)
    }

    @Test
    fun aPictureBigEnoughIsLeftAlone() {
        assertNull(generatedImageDisplaySize(400, 300, density = 2f))
        assertNull(generatedImageDisplaySize(64, 64, density = 1f), "the floor is inclusive")
        assertNull(generatedImageDisplaySize(0, 0, density = 2f))
        assertNull(generatedImageDisplaySize(8, 8, density = 0f))
    }

    // --------------------------------------------------- the shared budget --

    @Test
    fun theHeightBudgetIsFourHundredFortyEightOnATallScreen() {
        assertEquals(448f, generatedMediaMaxHeightDp(1000f), 0.01f)
        assertEquals(448f, generatedMediaMaxHeightDp(747f), 0.01f)
    }

    @Test
    fun aShortViewportCapsTheBudgetAtThreeFifthsOfIt() {
        assertEquals(300f, generatedMediaMaxHeightDp(500f), 0.01f)
        assertEquals(240f, generatedMediaMaxHeightDp(400f), 0.01f)
    }

    @Test
    fun anUnknownViewportKeepsTheHistoricalCap() {
        assertEquals(448f, generatedMediaMaxHeightDp(0f))
        assertEquals(448f, generatedMediaMaxHeightDp(-10f))
    }
}
