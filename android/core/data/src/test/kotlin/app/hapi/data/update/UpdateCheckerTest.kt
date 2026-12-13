package app.hapi.data.update

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/**
 * `GET /repos/miuiadmin/berry-hapi-android/releases/latest` against
 * MockWebServer: what the parser keeps, which asset wins the comparison, and
 * what each way of not answering turns into.
 */
class UpdateCheckerTest {

    private lateinit var server: MockWebServer

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @AfterTest
    fun tearDown() {
        server.shutdown()
    }

    private fun checker(currentVersionCode: Int = 3284, url: String = server.url("/latest").toString()) =
        UpdateChecker(
            client = OkHttpClient(),
            currentVersionCode = currentVersionCode,
            userAgent = "hapi-android/0.0.1-v29.268-stack (3284)",
            releaseUrl = url,
        )

    private fun releaseJson(
        tag: String = "v0.0.1-v29.268-stack",
        body: String = "Sticky list rows and a quieter composer.",
        draft: Boolean = false,
        prerelease: Boolean = false,
        assets: String = """
            [
              {"name": "berry-hapi-android-0.0.1-v29.268-stack-3285.apk",
               "browser_download_url": "https://example.test/app.apk", "size": 41943040},
              {"name": "checksums.sha256",
               "browser_download_url": "https://example.test/checksums.sha256", "size": 61},
              {"name": "source.tar.gz",
               "browser_download_url": "https://example.test/source.tar.gz", "size": 1024}
            ]
        """.trimIndent(),
    ): String = """
        {
          "tag_name": "$tag",
          "name": "hapi $tag",
          "body": "$body",
          "draft": $draft,
          "prerelease": $prerelease,
          "assets": $assets
        }
    """.trimIndent()

    @Test
    fun `a later asset version code is an available update, parsed whole`() = runBlocking {
        server.enqueue(MockResponse().setBody(releaseJson()))

        val result = checker().check()

        val update = assertIs<UpdateCheckResult.Available>(result).update
        assertEquals("v0.0.1-v29.268-stack", update.tagName)
        assertEquals("0.0.1-v29.268-stack", update.versionName)
        assertEquals(3285, update.versionCode)
        assertEquals("Sticky list rows and a quieter composer.", update.notes)
        assertEquals("berry-hapi-android-0.0.1-v29.268-stack-3285.apk", update.apk.name)
        assertEquals("https://example.test/app.apk", update.apk.url)
        assertEquals(41_943_040L, update.apk.sizeBytes)
        assertEquals("https://example.test/checksums.sha256", update.checksums?.url)
    }

    @Test
    fun `the same version code is up to date`() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                releaseJson(assets = """[{"name": "berry-hapi-android-0.0.1-v29.268-stack-3284.apk",
                    "browser_download_url": "https://example.test/app.apk", "size": 1}]"""),
            ),
        )

        val result = checker(currentVersionCode = 3284).check()

        val upToDate = assertIs<UpdateCheckResult.UpToDate>(result)
        assertEquals(3284, upToDate.remoteVersionCode)
    }

    @Test
    fun `an older version code is up to date, never a downgrade`() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                releaseJson(assets = """[{"name": "berry-hapi-android-0.0.1-v29.266-stack-3270.apk",
                    "browser_download_url": "https://example.test/app.apk", "size": 1}]"""),
            ),
        )

        val result = checker(currentVersionCode = 3284).check()

        assertEquals(3270, assertIs<UpdateCheckResult.UpToDate>(result).remoteVersionCode)
    }

    @Test
    fun `the request is anonymous and names this client`() = runBlocking {
        server.enqueue(MockResponse().setBody(releaseJson()))

        checker().check()

        val request = server.takeRequest()
        assertEquals("hapi-android/0.0.1-v29.268-stack (3284)", request.getHeader("User-Agent"))
        assertEquals("application/vnd.github+json", request.getHeader("Accept"))
        assertEquals("2022-11-28", request.getHeader("X-GitHub-Api-Version"))
        assertNull(request.getHeader("Authorization"), "the feed is public: no token may be sent")
    }

    @Test
    fun `a draft is not offered`() = runBlocking {
        server.enqueue(MockResponse().setBody(releaseJson(draft = true)))

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.NoRelease, failure)
    }

    @Test
    fun `a prerelease is not offered`() = runBlocking {
        server.enqueue(MockResponse().setBody(releaseJson(prerelease = true)))

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.NoRelease, failure)
    }

    @Test
    fun `a release with no installable asset says so`() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                releaseJson(assets = """[{"name": "source.tar.gz", "browser_download_url": "https://example.test/s.tar.gz", "size": 1}]"""),
            ),
        )

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.NoApkAsset, failure)
    }

    @Test
    fun `the greatest published version code wins when a release carries several`() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                releaseJson(
                    assets = """
                        [
                          {"name": "berry-hapi-android-0.0.1-v29.268-stack-3280.apk",
                           "browser_download_url": "https://example.test/old.apk", "size": 1},
                          {"name": "berry-hapi-android-0.0.1-v29.268-stack-3285.apk",
                           "browser_download_url": "https://example.test/new.apk", "size": 2}
                        ]
                    """.trimIndent(),
                ),
            ),
        )

        val update = assertIs<UpdateCheckResult.Available>(checker().check()).update

        assertEquals(3285, update.versionCode)
        assertEquals("https://example.test/new.apk", update.apk.url)
    }

    @Test
    fun `an exhausted quota is rate limiting, not a bare 403`() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setHeader("X-RateLimit-Remaining", "0")
                .setBody("""{"message": "API rate limit exceeded"}"""),
        )

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.RateLimited, failure)
    }

    @Test
    fun `a 429 is rate limiting even without the header`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(429).setBody(""))

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.RateLimited, failure)
    }

    @Test
    fun `a plain 403 keeps its status`() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(403)
                .setHeader("X-RateLimit-Remaining", "42")
                .setBody("""{"message": "Forbidden"}"""),
        )

        val failure = assertFailsWith<UpdateFailureException> { checker().check() }.failure

        assertEquals(UpdateFailure.Http(403), failure)
    }

    @Test
    fun `a missing release or a broken server keeps its status`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"message": "Not Found"}"""))
        server.enqueue(MockResponse().setResponseCode(500).setBody("nope"))

        assertEquals(UpdateFailure.Http(404), assertFailsWith<UpdateFailureException> { checker().check() }.failure)
        assertEquals(UpdateFailure.Http(500), assertFailsWith<UpdateFailureException> { checker().check() }.failure)
    }

    @Test
    fun `an answer that is not a release object is malformed, not empty`() = runBlocking {
        server.enqueue(MockResponse().setBody("<html>maintenance</html>"))
        server.enqueue(MockResponse().setBody("""{"assets": []}"""))

        assertEquals(
            UpdateFailure.MalformedRelease,
            assertFailsWith<UpdateFailureException> { checker().check() }.failure,
        )
        assertEquals(
            UpdateFailure.MalformedRelease,
            assertFailsWith<UpdateFailureException> { checker().check() }.failure,
        )
    }

    @Test
    fun `a feed that cannot be reached is offline`() = runBlocking {
        // Port 1 on loopback: refused before any TLS or JSON is involved.
        val failure = assertFailsWith<UpdateFailureException> {
            checker(url = "http://127.0.0.1:1/releases/latest").check()
        }.failure

        assertEquals(UpdateFailure.Offline, failure)
    }
}
