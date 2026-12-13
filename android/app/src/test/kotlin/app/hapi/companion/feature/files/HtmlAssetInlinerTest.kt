@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.files.HtmlAssetPolicy
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest

class HtmlAssetInlinerTest {

    private fun b64(text: String): String = Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8))

    // ── HtmlAssetPolicy.resolveRelativeAssetPath (web vectors) ───────────────

    @Test
    fun `resolves relative refs against the file directory`() {
        assertEquals("designs/a/tokens.css", HtmlAssetPolicy.resolveRelativeAssetPath("designs/a/index.html", "tokens.css"))
        assertEquals("designs/a/img/x.png", HtmlAssetPolicy.resolveRelativeAssetPath("designs/a/index.html", "./img/x.png?v=2#top"))
        assertEquals("designs/a/My Font.woff2", HtmlAssetPolicy.resolveRelativeAssetPath("designs/a/index.html", "fonts/../My%20Font.woff2"))
        assertEquals("/repo/site/img/logo.svg", HtmlAssetPolicy.resolveRelativeAssetPath("/repo/site/index.html", "img/logo.svg"))
    }

    @Test
    fun `never leaves the html file directory or reaches hidden files`() {
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("designs/a/index.html", "../shared/x.css"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("/repo/site/index.html", "../../.env"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("designs/a/index.html", "img/../../b/x.png"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("index.html", ".env"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("index.html", ".git/config"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("index.html", "a/.hidden/x.png"))
    }

    @Test
    fun `skips refs that are not workspace-relative`() {
        for (ref in listOf(
            "https://cdn.example/x.css", "//cdn.example/x.css", "data:image/png;base64,AA",
            "#anchor", "/root.css", "mailto:a@b", "",
        )) {
            assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("a/index.html", ref), ref)
        }
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("index.html", "../outside.css"))
        assertEquals("site/fonts/a.woff2", HtmlAssetPolicy.resolveRelativeAssetPath("site/css/main.css", "../fonts/a.woff2", "site/index.html"))
        assertNull(HtmlAssetPolicy.resolveRelativeAssetPath("site/css/main.css", "../../x.png", "site/index.html"))
    }

    @Test
    fun `isHtmlFile matches html and htm case-insensitively`() {
        assertTrue(HtmlAssetPolicy.isHtmlFile("designs/index.html"))
        assertTrue(HtmlAssetPolicy.isHtmlFile("A.HTM"))
        assertTrue(!HtmlAssetPolicy.isHtmlFile("notes.md"))
        assertTrue(!HtmlAssetPolicy.isHtmlFile("html"))
        assertTrue(!HtmlAssetPolicy.isHtmlFile("dir.html/readme"))
    }

    // ── inline: stylesheets, scripts, images and CSS url() assets ────────────

    private val files: Map<String, String> = mapOf(
        "site/tokens.css" to """@font-face { src: url("./fonts/a.woff2"); } body { background: url(img/bg.png); }""",
        "site/app.js" to """document.body.dataset.ready = "</script>"""",
        "site/fonts/a.woff2" to "FONT",
        "site/img/bg.png" to "BG",
        "site/logo.svg" to "<svg/>",
        "site/inline.png" to "INLINE",
        "site/css/main.css" to """@font-face { src: url(../fonts/a.woff2) } .x { background: url("../../outside.png") }""",
        "site/defer.js" to "init()",
    )

    private fun inliner(
        files: Map<String, String>,
        readCalls: MutableList<String>? = null,
        listCalls: MutableList<String>? = null,
        directories: Map<String, List<DirectoryEntry>> = emptyMap(),
        testBody: suspend HtmlAssetInliner.() -> Unit,
    ) = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val inliner = HtmlAssetInliner(
            readFileBase64 = { path ->
                readCalls?.add(path)
                files[path]?.let(::b64)
            },
            listDirectory = { dir ->
                listCalls?.add(dir)
                directories[dir] ?: emptyList()
            },
            computeDispatcher = dispatcher,
        )
        testBody(inliner)
    }

    @Test
    fun `inlines local stylesheets scripts images and css url assets`() = inliner(files) {
        val html = """<!doctype html><html><head>
            <link rel="stylesheet" href="tokens.css" media="screen">
            <link rel="stylesheet" href="https://cdn.example/remote.css">
            <style>.x { background: url('inline.png') }</style>
            </head><body>
            <img src="logo.svg" srcset="logo@2x.svg 2x">
            <img src="missing.png">
            <div style="background-image: url(inline.png)"></div>
            <script src="app.js"></script>
            </body></html>"""

        val out = inline(html, "site/index.html").document

        // The remote stylesheet link stays untouched.
        assertTrue(out.contains("""<link rel="stylesheet" href="https://cdn.example/remote.css">"""))
        // The local stylesheet becomes a <style> with media kept and both url()s inlined.
        assertTrue(out.contains("""<style media="screen">"""))
        assertTrue(out.contains("""url("data:font/woff2;base64,${b64("FONT")}")"""))
        assertTrue(out.contains("""url("data:image/png;base64,${b64("BG")}")"""))
        // The existing <style> block is rewritten in place.
        assertTrue(out.contains("""url("data:image/png;base64,${b64("INLINE")}")"""))
        // The svg image becomes a data URL and its srcset is dropped.
        val svgData = "data:image/svg+xml;base64,${b64("<svg/>")}"
        assertTrue(out.contains("""src="$svgData""""))
        assertTrue(!out.contains("srcset"))
        // A missing image keeps its src.
        assertTrue(out.contains("""src="missing.png""""))
        // The inline style attribute's url() is rewritten too (the same data
        // URL now appears in both the <style> block and the attribute).
        val inlineData = "data:image/png;base64,${b64("INLINE")}"
        assertTrue(out.indexOf(inlineData) != out.lastIndexOf(inlineData))
        // The script src becomes a data URL.
        assertTrue(out.contains("""src="data:text/javascript;base64,${b64(files.getValue("site/app.js"))}""""))
    }

    @Test
    fun `keeps url fragments such as svg named views`() = inliner(files) {
        val out = inline(
            """<head><style>.i { background: url("logo.svg#icon-view") }</style></head><body><img src="logo.svg#frag"></body>""",
            "site/index.html",
        ).document
        val dataUrl = "data:image/svg+xml;base64,${b64("<svg/>")}"
        assertTrue(out.contains("""url("$dataUrl#icon-view")"""))
        assertTrue(out.contains("""src="$dataUrl#frag""""))
    }

    @Test
    fun `keeps inlined scripts external so defer still applies`() = inliner(files) {
        val out = inline(
            """<head><script defer src="defer.js"></script></head><body></body>""",
            "site/index.html",
        ).document
        assertTrue(out.contains("<script defer"))
        assertTrue(out.contains("""src="data:text/javascript;base64,${b64("init()")}""""))
    }

    @Test
    fun `resolves stylesheet url against the stylesheet but bounds it by the html directory`() = inliner(files) {
        val out = inline(
            """<head><link rel="stylesheet" href="css/main.css"></head>""",
            "site/index.html",
        ).document
        assertTrue(out.contains("""url("data:font/woff2;base64,${b64("FONT")}")"""))
        // The out-of-directory url() is left untouched, never read.
        assertTrue(out.contains("""url("../../outside.png")"""))
    }

    @Test
    fun `only reads web asset file types for each reference kind`() {
        val readCalls = mutableListOf<String>()
        inliner(emptyMap(), readCalls) {
            val out = inline(
                """<head>
                <link rel="stylesheet" href="config.json">
                <style>body { background: url(keys/id_rsa) }</style>
                </head><body><script src="secrets.json"></script><img src="notes.txt"></body>""",
                "index.html",
            ).document
            assertTrue(readCalls.isEmpty())
            assertTrue(!out.contains(b64("secret")))
        }
    }

    @Test
    fun `stops inlining once the asset budget is spent in document order`() {
        val readCalls = mutableListOf<String>()
        inliner(emptyMap(), readCalls) {
            val images = (0 until HtmlAssetPolicy.MAX_INLINED_ASSETS + 5).joinToString("") { "<img src=\"img/$it.png\">" }
            val out = inline("<body>$images</body>", "index.html").document
            assertEquals(HtmlAssetPolicy.MAX_INLINED_ASSETS, readCalls.size)
            // Note: every read returns null here (empty file map), so no data
            // URLs appear; the budget still counts the attempts, like the web.
            assertTrue(readCalls.take(HtmlAssetPolicy.MAX_INLINED_ASSETS).all { it.startsWith("img/") })
        }
    }

    // ── the symlink guard (web withoutSymlinkedAssets vectors) ──────────────

    private val tree: Map<String, List<DirectoryEntry>> = mapOf(
        "site" to listOf(
            DirectoryEntry("index.html", "file"),
            DirectoryEntry("style.css", "other"),
            DirectoryEntry("fonts", "directory"),
            DirectoryEntry("linked", "other"),
        ),
        "site/fonts" to listOf(DirectoryEntry("a.woff2", "file")),
    )

    @Test
    fun `reads assets whose every path component is a plain directory or file`() {
        val readCalls = mutableListOf<String>()
        val listCalls = mutableListOf<String>()
        inliner(mapOf("site/fonts/a.woff2" to b64("x")), readCalls, listCalls, tree) {
            val out = inline("""<style>body { background: url(fonts/a.woff2) }</style>""", "site/index.html").document
            assertTrue(readCalls.contains("site/fonts/a.woff2"))
            assertEquals(listOf("site", "site/fonts"), listCalls)
            assertTrue(out.contains("data:font/woff2"))
        }
    }

    @Test
    fun `refuses symlinked files and anything below a symlinked directory`() {
        val readCalls = mutableListOf<String>()
        inliner(
            mapOf(
                "site/style.css" to b64("x"),
                "site/linked/x.png" to b64("x"),
                "site/fonts/missing.woff2" to b64("x"),
                "other/x.png" to b64("x"),
            ),
            readCalls,
            null,
            tree,
        ) {
            // style.css is a symlink (type "other") → refused before any read.
            val out = inline(
                """<head><link rel="stylesheet" href="style.css"></head><body><img src="linked/x.png"></body>""",
                "site/index.html",
            ).document
            assertTrue(readCalls.isEmpty())
            assertTrue(out.contains("""href="style.css""""))
            assertTrue(out.contains("""src="linked/x.png""""))
        }
    }

    @Test
    fun `caches directory listings within one document`() {
        val listCalls = mutableListOf<String>()
        inliner(
            mapOf("site/fonts/a.woff2" to b64("x"), "site/fonts/b.woff2" to b64("y")),
            null,
            listCalls,
            mapOf(
                "site" to listOf(DirectoryEntry("index.html", "file"), DirectoryEntry("fonts", "directory")),
                "site/fonts" to listOf(DirectoryEntry("a.woff2", "file"), DirectoryEntry("b.woff2", "file")),
            ),
        ) {
            val out = inline(
                """<style>a { background: url(fonts/a.woff2) } b { background: url(fonts/b.woff2) }</style>""",
                "site/index.html",
            ).document
            // Both assets share the cached listings of "site" and "site/fonts".
            assertEquals(listOf("site", "site/fonts"), listCalls)
            assertTrue(out.contains("data:font/woff2"))
        }
    }
}
