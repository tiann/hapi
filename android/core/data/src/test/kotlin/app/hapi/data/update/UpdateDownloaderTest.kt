package app.hapi.data.update

import java.io.File
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * The download half of the update flow: streaming into `cache/updates/`, the
 * sha256 the release publishes, and the two refusals (a digest that disagrees,
 * a digest the release does not list) that keep an unverified APK away from the
 * installer.
 */
class UpdateDownloaderTest {

    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var client: OkHttpClient
    private lateinit var downloads: File

    private val apkBytes = ByteArray(200_000) { (it % 251).toByte() }

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = OkHttpClient()
        downloads = File(temp.root, "updates")
    }

    @AfterTest
    fun tearDown() {
        server.shutdown()
    }

    private fun downloader() = UpdateDownloader(client = client, downloadsDir = downloads, userAgent = "test-agent")

    private fun update(
        apkName: String = "berry-hapi-android-0.0.1-v29.268-stack-3285.apk",
        checksums: ReleaseAsset? = null,
    ) = AvailableUpdate(
        tagName = "v0.0.1-v29.268-stack",
        versionName = "0.0.1-v29.268-stack",
        versionCode = 3285,
        notes = "",
        apk = ReleaseAsset(apkName, server.url("/app.apk").toString(), apkBytes.size.toLong()),
        checksums = checksums,
    )

    private fun checksumsAsset() = ReleaseAsset(
        CHECKSUMS_ASSET_NAME,
        server.url("/checksums.sha256").toString(),
        64,
    )

    private fun digestOf(bytes: ByteArray): String {
        val file = File(temp.root, "probe.bin").apply { writeBytes(bytes) }
        return sha256Hex(file)
    }

    @Test
    fun `downloads, reports progress, and keeps a file the published digest matches`() = runBlocking {
        val digest = digestOf(apkBytes)
        server.enqueue(MockResponse().setBody("$digest  berry-hapi-android-0.0.1-v29.268-stack-3285.apk\n"))
        server.enqueue(MockResponse().setBody(okio.Buffer().write(apkBytes)))

        val progress = mutableListOf<DownloadProgress>()
        val file = downloader().download(update(checksums = checksumsAsset())) { progress += it }

        assertEquals("berry-hapi-android-0.0.1-v29.268-stack-3285.apk", file.name)
        assertTrue(file.isFile)
        assertTrue(apkBytes.contentEquals(file.readBytes()))
        assertEquals(digest, sha256Hex(file))
        // One report before the first buffer, then one per buffer: the last one is the whole file.
        assertTrue(progress.size >= 2)
        assertEquals(0L, progress.first().bytesRead)
        assertEquals(apkBytes.size.toLong(), progress.last().bytesRead)
        assertTrue(progress.last().known)
        assertEquals(100, progress.last().percent)
        // Nothing half-written survives a successful download.
        assertFalse(File(downloads, "${file.name}.part").exists())
    }

    @Test
    fun `a digest that disagrees is refused, and the file is not left behind`() = runBlocking {
        // The published digest names different bytes than the server sends.
        val otherDigest = digestOf(ByteArray(apkBytes.size) { 7 })
        server.enqueue(MockResponse().setBody("$otherDigest  berry-hapi-android-0.0.1-v29.268-stack-3285.apk\n"))
        server.enqueue(MockResponse().setBody(okio.Buffer().write(apkBytes)))

        val failure = assertFailsWith<UpdateFailureException> {
            downloader().download(update(checksums = checksumsAsset()))
        }.failure

        val mismatch = failure as UpdateFailure.ChecksumMismatch
        assertEquals(otherDigest, mismatch.expected)
        assertEquals(digestOf(apkBytes), mismatch.actual)
        assertFalse(File(downloads, "berry-hapi-android-0.0.1-v29.268-stack-3285.apk").exists())
        assertFalse(File(downloads, "berry-hapi-android-0.0.1-v29.268-stack-3285.apk.part").exists())
    }

    @Test
    fun `a checksums asset that does not list the file refuses the download`() = runBlocking {
        val digest = digestOf(apkBytes)
        server.enqueue(MockResponse().setBody("$digest  some-other-file.apk\n"))

        val failure = assertFailsWith<UpdateFailureException> {
            downloader().download(update(checksums = checksumsAsset()))
        }.failure

        assertEquals(UpdateFailure.ChecksumMissing, failure)
        // The APK was never even asked for.
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `a release that publishes no checksums asset still downloads`() = runBlocking {
        server.enqueue(MockResponse().setBody(okio.Buffer().write(apkBytes)))

        val file = downloader().download(update())

        assertTrue(apkBytes.contentEquals(file.readBytes()))
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `the asset name is what the file is called, and never a path`() = runBlocking {
        server.enqueue(MockResponse().setBody(okio.Buffer().write(apkBytes)))

        val file = downloader().download(update(apkName = "berry-hapi-android-0.0.1-v29.268-stack-3285.apk"))

        assertEquals(downloads.absolutePath, file.parentFile?.absolutePath)
        assertEquals("berry-hapi-android-0.0.1-v29.268-stack-3285.apk", file.name)
    }

    @Test
    fun `an asset that is not an apk is refused before any byte moves`() = runBlocking {
        val failure = assertFailsWith<UpdateFailureException> {
            downloader().download(update(apkName = "../../etc/passwd"))
        }.failure

        assertEquals(UpdateFailure.NoApkAsset, failure)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `a download name is reduced to its base name, or refused`() {
        assertEquals("passwd.apk", safeDownloadName("../passwd.apk"))
        assertEquals("app-3284.apk", safeDownloadName("dir/app-3284.apk"))
        assertEquals("app-3284.apk", safeDownloadName("app-3284.apk"))
        assertFailsWith<UpdateFailureException> { safeDownloadName("app-3284.txt") }
        assertFailsWith<UpdateFailureException> { safeDownloadName("app-3284.apk/") }
        assertFailsWith<UpdateFailureException> { safeDownloadName("..") }
        assertFailsWith<UpdateFailureException> { safeDownloadName("") }
    }

    @Test
    fun `a failed download leaves no part file and no apk`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(500).setBody("boom"))

        val failure = assertFailsWith<UpdateFailureException> { downloader().download(update()) }.failure

        assertEquals(UpdateFailure.Http(500), failure)
        assertFalse(File(downloads, "berry-hapi-android-0.0.1-v29.268-stack-3285.apk").exists())
        assertFalse(File(downloads, "berry-hapi-android-0.0.1-v29.268-stack-3285.apk.part").exists())
    }

    @Test
    fun `an unwritable cache is a storage failure, not a network one`() = runBlocking {
        val blocked = File(temp.root, "not-a-directory").apply { writeText("x") }

        val failure = assertFailsWith<UpdateFailureException> {
            UpdateDownloader(client = client, downloadsDir = blocked, userAgent = "test-agent").download(update())
        }.failure

        assertEquals(UpdateFailure.Storage, failure)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `the download request is anonymous and asks for bytes`() = runBlocking {
        server.enqueue(MockResponse().setBody(okio.Buffer().write(apkBytes)))

        downloader().download(update())

        val request = server.takeRequest()
        assertEquals("test-agent", request.getHeader("User-Agent"))
        assertEquals("application/octet-stream", request.getHeader("Accept"))
        assertEquals(null, request.getHeader("Authorization"))
    }
}
