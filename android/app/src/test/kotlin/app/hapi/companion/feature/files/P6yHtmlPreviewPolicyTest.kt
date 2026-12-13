@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * P6y-D: the sandboxed HTML preview's two halves of the resource contract.
 *
 * 1. [HtmlPreviewPolicy] — the WebView's allowlist, exercised as a pure table:
 *    remote `https`/`data:`/`blob:`/`about:` sub-resources load (the web twin
 *    renders in an iframe with `sandbox="allow-scripts"` and no CSP, so it can
 *    reach a CDN too), everything else is refused, and *every* top-level
 *    navigation is intercepted (the preview is a dead end).
 * 2. The per-asset 4 MiB ceiling — web `HtmlFilePreview`'s
 *    `MAX_ASSET_FILE_BYTES` sent as `?maxBytes=` — is what the ViewModel hands
 *    the gateway for every inlined asset (including a CSS `url()` target read
 *    while rewriting a nested stylesheet), while the ordinary source-mode read
 *    of the file itself stays unbounded.
 */
class P6yHtmlPreviewPolicyTest {

    // ------------------------------------------------------------- policy --

    @Test
    fun `the allowlist is exactly https data blob and about`() {
        assertEquals(setOf("https", "data", "blob", "about"), HtmlPreviewPolicy.RESOURCE_SCHEMES)
    }

    @Test
    fun `remote https sub-resources load`() {
        // An `<img src="https://…">` and a CDN stylesheet: the web iframe's own
        // capability, which the old `blockNetworkLoads = true` took away.
        assertTrue(HtmlPreviewPolicy.allowsResource("https://cdn.example/x.css"))
        assertTrue(HtmlPreviewPolicy.allowsResource("https://cdn.example/img/logo.png?v=2#frag"))
        // The scheme check is case-insensitive (URIs are).
        assertTrue(HtmlPreviewPolicy.allowsResource("HTTPS://cdn.example/x.css"))
        assertTrue(HtmlPreviewPolicy.allowsResource("HtTpS://cdn.example/x.css"))
        // Surrounding whitespace is not a scheme.
        assertTrue(HtmlPreviewPolicy.allowsResource("  https://cdn.example/x.css  "))
    }

    @Test
    fun `data blob and about sub-resources load`() {
        // The inliner's own output.
        assertTrue(HtmlPreviewPolicy.allowsResource("data:image/png;base64,iVBORw0KGgo="))
        assertTrue(HtmlPreviewPolicy.allowsResource("DATA:text/css;base64,Ym9keXt9"))
        // Script-minted object URLs (what the web iframe may create too).
        assertTrue(HtmlPreviewPolicy.allowsResource("blob:https://hapi-preview.invalid/6f1c2b0e-uuid"))
        assertTrue(HtmlPreviewPolicy.allowsResource("about:blank"))
    }

    @Test
    fun `every other scheme is refused`() {
        // Cleartext would be the mixed-content hole; local files, providers and
        // intents are the app's own surface; javascript: is script evaluation,
        // not a sub-resource, so it is never a URL the preview may load.
        assertFalse(HtmlPreviewPolicy.allowsResource("http://cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("HTTP://cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("file:///work/fixture.txt"))
        assertFalse(HtmlPreviewPolicy.allowsResource("file:///data/data/app.hapi.companion/databases/hapi"))
        assertFalse(HtmlPreviewPolicy.allowsResource("content://com.android.providers.media.documents/x"))
        assertFalse(HtmlPreviewPolicy.allowsResource("ftp://files.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("intent://scan/#Intent;scheme=zxing;end"))
        assertFalse(HtmlPreviewPolicy.allowsResource("javascript:alert(1)"))
        assertFalse(HtmlPreviewPolicy.allowsResource("JavaScript:alert(1)"))
        assertFalse(HtmlPreviewPolicy.allowsResource("chrome://settings"))
        assertFalse(HtmlPreviewPolicy.allowsResource("ws://cdn.example/socket"))
    }

    @Test
    fun `blank null and malformed urls fail closed`() {
        assertFalse(HtmlPreviewPolicy.allowsResource(null))
        assertFalse(HtmlPreviewPolicy.allowsResource(""))
        assertFalse(HtmlPreviewPolicy.allowsResource("   "))
        // No scheme at all (RFC 3986 `ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":"`).
        assertFalse(HtmlPreviewPolicy.allowsResource("cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("//cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("://cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("https//cdn.example/x.css"))
        // A scheme that does not start with a letter, or holds a non-scheme char.
        assertFalse(HtmlPreviewPolicy.allowsResource("1https://cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("ht!tps://cdn.example/x.css"))
        assertFalse(HtmlPreviewPolicy.allowsResource("https ://cdn.example/x.css"))
    }

    @Test
    fun `every top-level navigation is intercepted`() {
        // External https — the case `shouldOverrideUrlLoading` must not let through.
        assertTrue(HtmlPreviewPolicy.blocksNavigation("https://evil.example/steal"))
        assertTrue(HtmlPreviewPolicy.blocksNavigation("http://evil.example/steal"))
        assertTrue(HtmlPreviewPolicy.blocksNavigation("intent://evil.example#Intent;end"))
        assertTrue(HtmlPreviewPolicy.blocksNavigation("file:///work/fixture.txt"))
        assertTrue(HtmlPreviewPolicy.blocksNavigation("about:blank"))
        assertTrue(HtmlPreviewPolicy.blocksNavigation(""))
        assertTrue(HtmlPreviewPolicy.blocksNavigation(null))
    }

    // ------------------------------------------------------ 4 MiB ceiling --

    @Test
    fun `every inlined asset is read with the 4 MiB ceiling`() = runTest {
        val gateway = RecordingGateway(HTML_WORKSPACE)
        val viewModel = viewer("preview/index.html", gateway)
        viewModel.start()
        advanceUntilIdle()

        val document = assertIs<FileViewerViewModel.HtmlPreviewUiState.Ready>(viewModel.htmlDocument.value).document
        // The inliner really read them: the image and the nested CSS asset are data URLs.
        assertTrue(document.contains("data:image/png;base64,"), document)

        val bounded = gateway.boundedReads
        assertEquals(
            setOf("preview/css/app.css", "preview/js/app.js", "preview/img/logo.png", "preview/css/bg.png"),
            bounded.map { it.path }.toSet(),
        )
        assertTrue(
            bounded.all { it.maxBytes == 4L * 1024 * 1024 },
            "every asset read carries MAX_ASSET_FILE_BYTES: $bounded",
        )
        assertEquals(4L * 1024 * 1024, FileViewerViewModel.HTML_PREVIEW_MAX_ASSET_BYTES)
    }

    @Test
    fun `a nested CSS url asset carries the ceiling too`() = runTest {
        val gateway = RecordingGateway(HTML_WORKSPACE)
        val viewModel = viewer("preview/index.html", gateway)
        viewModel.start()
        advanceUntilIdle()

        // `css/app.css` is read as a stylesheet, then its `url('./bg.png')` is
        // resolved and read in the binary phase — same reader, same ceiling.
        val cssRead = gateway.reads.filter { it.path == "preview/css/app.css" }
        val bgRead = gateway.reads.filter { it.path == "preview/css/bg.png" }
        assertEquals(1, cssRead.size, "reads: ${gateway.reads}")
        assertEquals(1, bgRead.size, "reads: ${gateway.reads}")
        assertEquals(4L * 1024 * 1024, cssRead.single().maxBytes)
        assertEquals(4L * 1024 * 1024, bgRead.single().maxBytes)
        // Both went through the bounded entry point, not the plain read.
        assertEquals(0, gateway.reads.count { it.maxBytes == null && it.path.startsWith("preview/css/") })
    }

    @Test
    fun `the source-mode read of the file itself stays unbounded`() = runTest {
        val gateway = RecordingGateway(HTML_WORKSPACE)
        val viewModel = viewer("preview/index.html", gateway)
        viewModel.start()
        advanceUntilIdle()

        // The file under view is read through the ordinary `readFile` (null
        // ceiling): the cap is per *asset*, not on what the user opened.
        val contentRead = gateway.reads.firstOrNull { it.path == "preview/index.html" }
        assertEquals(RecordingGateway.Read(path = "preview/index.html", maxBytes = null), contentRead)

        // A plain text file has no preview document at all — one unbounded read.
        val markdownGateway = RecordingGateway(HTML_WORKSPACE + ("preview/notes.md" to "# Notes"))
        val markdown = viewer("preview/notes.md", markdownGateway)
        markdown.start()
        advanceUntilIdle()
        assertIs<FileViewerViewModel.HtmlPreviewUiState.Inactive>(markdown.htmlDocument.value)
        assertEquals(listOf(RecordingGateway.Read("preview/notes.md", null)), markdownGateway.reads)
    }

    // -------------------------------------------------------------- harness --

    private fun TestScope.viewer(path: String, gateway: FilesGateway): FileViewerViewModel {
        val dispatcher = StandardTestDispatcher(testScheduler)
        return FileViewerViewModel(
            sessionId = "s1",
            path = path,
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            computeDispatcher = dispatcher,
        )
    }

    /**
     * Records the ceiling each read carried: the unbounded [readFile] records
     * null, [readFileBounded] records what it was handed. Listings are derived
     * from the workspace map so the inliner's symlink guard sees plain
     * files/directories.
     */
    private class RecordingGateway(private val files: Map<String, String>) : FilesGateway {

        data class Read(val path: String, val maxBytes: Long?)

        val reads = mutableListOf<Read>()
        val boundedReads: List<Read> get() = reads.filter { it.maxBytes != null }

        override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = false)
        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = false)
        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?) =
            GitCommandResponse(success = false)

        override suspend fun searchFiles(sessionId: String, query: String, limit: Int) =
            FileSearchResponse(success = false)

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
            reads += Read(path, null)
            return response(path)
        }

        override suspend fun readFileBounded(sessionId: String, path: String, maxBytes: Long): FileReadResponse {
            reads += Read(path, maxBytes)
            return response(path)
        }

        override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse {
            val dir = path.orEmpty()
            val prefix = if (dir.isEmpty()) "" else "$dir/"
            val entries = LinkedHashMap<String, DirectoryEntry>()
            for (file in files.keys) {
                if (!file.startsWith(prefix)) continue
                val rest = file.substring(prefix.length)
                if (rest.isEmpty()) continue
                val name = rest.substringBefore('/')
                entries[name] = if ('/' in rest) {
                    DirectoryEntry(name = name, type = "directory")
                } else {
                    DirectoryEntry(name = name, type = "file")
                }
            }
            return ListDirectoryResponse(success = true, entries = entries.values.toList())
        }

        private fun response(path: String): FileReadResponse {
            val text = files[path] ?: return FileReadResponse(success = false, error = "Not found")
            return FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8)),
                size = text.toByteArray(Charsets.UTF_8).size.toLong(),
                modified = 1L,
            )
        }
    }

    private companion object {
        /** A workspace page with a stylesheet, a script, an image and a nested CSS `url()`. */
        val HTML_WORKSPACE: Map<String, String> = mapOf(
            "preview/index.html" to
                """<html><head><link rel="stylesheet" href="css/app.css"></head>""" +
                """<body><h1>Hello</h1><img src="img/logo.png"><script src="js/app.js"></script></body></html>""",
            "preview/css/app.css" to """body{background:url('./bg.png')}""",
            "preview/css/bg.png" to "BGDATA",
            "preview/img/logo.png" to "PNGDATA",
            "preview/js/app.js" to "console.log(1)",
        )
    }
}
