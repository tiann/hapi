package app.hapi.companion.ui.markdown

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import coil.decode.DataSource
import coil.request.Options
import java.io.FileNotFoundException
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking
import okio.buffer
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Workspace-file images are fetched through the session file API (web
 * `api.readSessionFile(sessionId, path, 10MB)`): the fetcher asks the reader
 * for exactly the capped path and hands the returned bytes + MIME type to
 * Coil; a null answer (missing file, RPC failure, over the cap) is an error,
 * never an empty image.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class SessionImageFetcherTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val options = Options(context)

    @Test
    fun `fetch reads the capped path through the reader and exposes the image mime`() = runBlocking<Unit> {
        val calls = mutableListOf<Triple<String, String, Long>>()
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3)
        val fetcher = SessionImageFetcher(
            data = SessionImageRequest(sessionId = "s1", path = "docs/shot.png"),
            options = options,
        ) { sessionId, path, maxBytes ->
            calls += Triple(sessionId, path, maxBytes)
            png
        }

        val result = fetcher.fetch() as coil.fetch.SourceResult

        assertEquals(listOf(Triple("s1", "docs/shot.png", MAX_MARKDOWN_IMAGE_BYTES)), calls)
        assertEquals("image/png", result.mimeType)
        assertEquals(DataSource.NETWORK, result.dataSource)
        assertContentEquals(png, result.source.source().readByteArray())
    }

    @Test
    fun `fetch fails when the reader has nothing to return`() = runBlocking<Unit> {
        val fetcher = SessionImageFetcher(
            data = SessionImageRequest(sessionId = "s1", path = "missing.png"),
            options = options,
        ) { _, _, _ -> null }

        assertFailsWith<FileNotFoundException> { fetcher.fetch() }
    }

    @Test
    fun `keyer keys one cache entry per session file and the factory wires the reader`() = runBlocking<Unit> {
        val request = SessionImageRequest(sessionId = "s1", path = "a.png")
        assertEquals("hapi-session-image:s1:a.png", SessionImageKeyer().key(request, options))
        assertEquals("hapi-session-image:s2:a.png", SessionImageKeyer().key(request.copy(sessionId = "s2"), options))

        val fetcher = SessionImageFetcher.Factory { _, _, _ -> byteArrayOf(1) }
            .create(SessionImageRequest("s2", "b.jpg"), options, coil.ImageLoader(context))
        val result = fetcher.fetch() as coil.fetch.SourceResult
        assertEquals("image/jpeg", result.mimeType)
        assertEquals(1, result.source.source().buffer().readByte().toInt())
    }
}
