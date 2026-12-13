package app.hapi.companion.ui.markdown

import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.protocol.markdown.MarkdownTransforms
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.test.runTest
import org.commonmark.node.Image
import org.commonmark.node.Node

class MarkdownImagesTest {

    // ── src routing (web `denyOnlyTransform` parity) ─────────────────────────

    @Test
    fun `scheme-less srcs stay relative like the web pass-through`() {
        assertEquals(MarkdownImageSrc.Relative("assets/shot.png"), resolveMarkdownImageSrc("assets/shot.png"))
        assertEquals(
            MarkdownImageSrc.Relative("/api/sessions/s1/generated-images/g1"),
            resolveMarkdownImageSrc("/api/sessions/s1/generated-images/g1"),
        )
        assertEquals(MarkdownImageSrc.Relative("#fragment"), resolveMarkdownImageSrc("#fragment"))
        // web 同构: protocol-relative srcs classify as relative (the web lets the
        // browser dispatch them cross-origin; native hub-joins and fails safe).
        assertEquals(MarkdownImageSrc.Relative("//cdn.example.com/x.png"), resolveMarkdownImageSrc("//cdn.example.com/x.png"))
    }

    @Test
    fun `http and https srcs are absolute loadable images`() {
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/a.png"), resolveMarkdownImageSrc("https://example.com/a.png"))
        assertEquals(MarkdownImageSrc.Absolute("http://example.com/b.webp?x=1"), resolveMarkdownImageSrc("http://example.com/b.webp?x=1"))
    }

    @Test
    fun `denied and unrenderable schemes degrade to the link fallback`() {
        // The web strips data: srcs (known upstream limitation); native matches.
        assertNull(resolveMarkdownImageSrc("data:image/png;base64,AAAA"))
        assertNull(resolveMarkdownImageSrc("javascript:alert(1)"))
        assertNull(resolveMarkdownImageSrc("vbscript:x"))
        assertNull(resolveMarkdownImageSrc("file:///etc/logo.png"))
        // A browser cannot render these as images either; native keeps today's
        // classified-link degradation instead of a broken image.
        assertNull(resolveMarkdownImageSrc("mailto:a@b.example"))
        assertNull(resolveMarkdownImageSrc("vscode://file/a.png"))
        assertNull(resolveMarkdownImageSrc("C:/win/path.png"))
        assertNull(resolveMarkdownImageSrc("   "))
        assertNull(resolveMarkdownImageSrc(""))
    }

    @Test
    fun `percent-encoded and control-character scheme bypasses are unwrapped`() {
        // A literal colon with obfuscation still unwraps to a denied scheme.
        assertNull(resolveMarkdownImageSrc("java\nscript:alert(1)"))
        assertNull(resolveMarkdownImageSrc("java%0Ascript:alert(1)"))
        // web 同构: a src with NO literal colon (the %253A stays encoded) is
        // scheme-less, so the web passes it through as a relative URL too —
        // harmless as an image request (the hub 404s it).
        assertEquals(
            MarkdownImageSrc.Relative("javascript%253Aalert(1)"),
            resolveMarkdownImageSrc("javascript%253Aalert(1)"),
        )
    }

    // ── spec building (inline vs fallback decision) ──────────────────────────

    private val hubResolver: (String) -> String? = { path ->
        "https://hub.example.test/${path.trimStart('/')}"
    }

    @Test
    fun `absolute srcs render regardless of media availability`() {
        val spec = markdownInlineImageSpec("https://example.com/a.png", "alt text", 0)
        assertEquals("hapi-md-img:0", spec?.id)
        assertEquals("https://example.com/a.png", spec?.url)
        assertEquals(false, spec?.authed)
    }

    @Test
    fun `relative srcs need the authed loader and a live resolver`() {
        assertNull(markdownInlineImageSpec("/api/x.png", "a", 0, hubResolver, hasAuthedLoader = false))
        assertNull(markdownInlineImageSpec("/api/x.png", "a", 0, { null }, hasAuthedLoader = true))
        val spec = markdownInlineImageSpec("/api/x.png", "a", 1, hubResolver, hasAuthedLoader = true)
        assertEquals("hapi-md-img:1", spec?.id)
        assertEquals("https://hub.example.test/api/x.png", spec?.url)
        assertEquals(true, spec?.authed)
    }

    @Test
    fun `denied srcs never produce a spec`() {
        assertNull(markdownInlineImageSpec("data:image/png;base64,AAAA", "a", 0, hubResolver, hasAuthedLoader = true))
    }

    // ── workspace srcs (web `ChatMarkdownImage`) ──────────────────────────────

    private val pngBase64 = "iVBORw0KGgo="

    @Test
    fun `relative workspace images become workspace specs when the reader is wired`() {
        val spec = markdownInlineImageSpec(
            destination = "shots/bug.png",
            alt = "the bug",
            ordinal = 2,
            hubMediaUrl = hubResolver,
            hasAuthedLoader = true,
            hasWorkspaceReader = true,
        )
        assertEquals("hapi-md-img:2", spec?.id)
        assertEquals("shots/bug.png", spec?.workspacePath)
        assertEquals("shots/bug.png", spec?.url)
        // The read rides the authed files route, not the image loader.
        assertEquals(false, spec?.authed)
    }

    @Test
    fun `without a workspace reader a relative src keeps the hub route`() {
        val spec = markdownInlineImageSpec("shots/bug.png", "a", 0, hubResolver, hasAuthedLoader = true)
        assertEquals("https://hub.example.test/shots/bug.png", spec?.url)
        assertEquals(true, spec?.authed)
        assertNull(spec?.workspacePath)
        // And a non-image relative src never looks like a workspace file.
        val route = markdownInlineImageSpec("/api/x", "a", 0, hubResolver, hasAuthedLoader = true, hasWorkspaceReader = true)
        assertEquals("https://hub.example.test/api/x", route?.url)
        assertNull(route?.workspacePath)
        // With a reader but no hub route, only the workspace kind survives.
        assertNull(markdownInlineImageSpec("shots/bug.png", "a", 0, { null }, hasAuthedLoader = false))
        // A protocol-relative src is another origin's picture, never a workspace path.
        val cdn = markdownInlineImageSpec(
            destination = "//cdn.example.com/x.png",
            alt = "a",
            ordinal = 0,
            hubMediaUrl = hubResolver,
            hasAuthedLoader = true,
            hasWorkspaceReader = true,
        )
        assertEquals("https://hub.example.test/cdn.example.com/x.png", cdn?.url)
        assertNull(cdn?.workspacePath)
        // Query/fragment tails do not hide the extension.
        assertEquals(true, isWorkspaceImagePath("shots/bug.png?raw=1#top"))
        assertEquals(false, isWorkspaceImagePath("shots/README"))
    }

    @Test
    fun `a workspace image reads into exact bytes`() = runTest {
        val bytes = markdownWorkspaceImageBytes("shots/bug.png") { path ->
            if (path == "shots/bug.png") pngBase64 else null
        }
        assertEquals(pngBase64, bytes?.let { java.util.Base64.getEncoder().encodeToString(it) })
    }

    @Test
    fun `a workspace image that is missing or unreadable reads to null`() = runTest {
        // 404: the hub has no such file, and the picture degrades to its link.
        assertNull(markdownWorkspaceImageBytes("shots/gone.png") { null })
        // A transport failure is the same answer, not a crash.
        assertNull(markdownWorkspaceImageBytes("shots/bug.png") { error("offline") })
        // Not an image by extension: never read at all.
        var reads = 0
        assertNull(markdownWorkspaceImageBytes("notes.md") { reads += 1; pngBase64 })
        assertEquals(0, reads)
        // An undecodable payload is refused, and so is an empty one.
        assertNull(markdownWorkspaceImageBytes("shots/bug.png") { "not base64 %%%" })
        assertNull(markdownWorkspaceImageBytes("shots/bug.png") { "" })
    }

    // ── intrinsic shape (native: 3:4 placeholder, exact once decoded) ─────────

    @Test
    fun `an undecoded or failed picture keeps the 3 by 4 box`() {
        assertEquals(INLINE_IMAGE_FALLBACK_ASPECT, markdownImageBoxAspect(null))
        assertEquals(INLINE_IMAGE_FALLBACK_ASPECT, markdownImageBoxAspect(0f))
        assertEquals(INLINE_IMAGE_FALLBACK_ASPECT, markdownImageBoxAspect(-2f))
        assertEquals(INLINE_IMAGE_FALLBACK_ASPECT, markdownImageBoxAspect(Float.NaN))
        assertEquals(3f / 4f, INLINE_IMAGE_FALLBACK_ASPECT)
    }

    @Test
    fun `a decoded picture reserves its own shape inside sane bounds`() {
        // A 400x200 picture is twice as wide as it is tall.
        assertEquals(0.5f, markdownImageBoxAspect(200f / 400f))
        // A portrait phone screenshot keeps its shape.
        assertEquals(2.16f, markdownImageBoxAspect(2160f / 1000f))
        // Past the bounds the box letterboxes instead of eating the transcript.
        assertEquals(INLINE_IMAGE_MAX_ASPECT, markdownImageBoxAspect(40f))
        assertEquals(INLINE_IMAGE_MIN_ASPECT, markdownImageBoxAspect(0.001f))
    }

    @Test
    fun `the aspect cache records decodes and ignores degenerate sizes`() {
        val aspects = MarkdownImageAspects()
        assertNull(aspects.aspectFor("workspace:shots/bug.png"))
        aspects.record("workspace:shots/bug.png", 400f, 200f)
        assertEquals(0.5f, aspects.aspectFor("workspace:shots/bug.png"))
        aspects.record("workspace:shots/bug.png", 0f, 200f)
        aspects.record("workspace:shots/bug.png", Float.NaN, 10f)
        assertEquals(0.5f, aspects.aspectFor("workspace:shots/bug.png"))
        assertEquals("workspace:shots/bug.png", workspaceSpec().modelKey)
    }

    @Test
    fun `placeholder heights follow the recorded shape and fall back to 3 by 4`() {
        val density = Density(2f)
        val width = 100.dp
        val aspects = MarkdownImageAspects()
        val known = workspaceSpec()
        val unknown = known.copy(id = "hapi-md-img:1", workspacePath = "shots/other.png", url = "shots/other.png")
        aspects.record(known.modelKey, 400f, 200f)

        val content = markdownImageInlineContent(
            specs = listOf(known, unknown),
            maxWidth = width,
            density = density,
            media = ChatMedia(imageLoader = null, generatedImageUrl = { null }),
            aspects = aspects,
        )
        // The box is the column's width, its height that width times the shape.
        val widthSp = with(density) { width.toSp() }
        assertEquals(widthSp, content.getValue(known.id).placeholder.width)
        assertEquals(with(density) { (width * 0.5f).toSp() }, content.getValue(known.id).placeholder.height)
        // Nothing has decoded this one yet: the 3:4 default reserves the room.
        assertEquals(
            with(density) { (width * INLINE_IMAGE_FALLBACK_ASPECT).toSp() },
            content.getValue(unknown.id).placeholder.height,
        )
    }

    private fun workspaceSpec() = MarkdownInlineImageSpec(
        id = "hapi-md-img:0",
        alt = "the bug",
        url = "shots/bug.png",
        authed = false,
        workspacePath = "shots/bug.png",
    )

    // ── alt extraction ────────────────────────────────────────────────────────

    @Test
    fun `alt text collects nested inline literals`() {
        assertEquals("shot of the bug", imageAltText(onlyImage("![*shot* of the `bug`](u)")))
        assertEquals("", imageAltText(onlyImage("![](u)")))
    }

    // ── placeholder key uniqueness and stability ─────────────────────────────

    @Test
    fun `image placeholder ids are unique per span and stable across parses`() {
        val text = "before ![one](https://a/1.png) middle ![two](assets/2.png) ![three](https://a/3.png) after"
        val first = renderedIds(MarkdownTransforms.parse(text))
        val second = renderedIds(MarkdownTransforms.parse(text))
        assertEquals(listOf("hapi-md-img:0", "hapi-md-img:1", "hapi-md-img:2"), first)
        assertEquals(first, second)
        assertEquals(first.size, first.toSet().size)
    }

    @Test
    fun `ordinals count every image node so degraded images never shift later ids`() {
        val text = "![denied](data:image/png;base64,AA) ![kept](https://a/1.png)"
        val doc = MarkdownTransforms.parse(text)
        // The denied image consumes ordinal 0 (mirroring the walker's counter);
        // the kept one stays at ordinal 1 in both parses.
        assertEquals(listOf(null, "hapi-md-img:1"), specIdsWithDegradation(doc))
        assertEquals(specIdsWithDegradation(MarkdownTransforms.parse(text)), specIdsWithDegradation(doc))
    }

    // ── helpers (mirror the production walker's document-order traversal) ─────

    private fun onlyImage(markdown: String): Image {
        val doc = MarkdownTransforms.parse(markdown)
        val images = collectImages(doc)
        assertEquals(1, images.size, "expected exactly one image in: $markdown")
        return images.first()
    }

    private fun renderedIds(doc: Node): List<String> =
        specIdsWithDegradation(doc).filterNotNull()

    private fun specIdsWithDegradation(doc: Node): List<String?> {
        val ids = mutableListOf<String?>()
        collectImages(doc).forEachIndexed { ordinal, image ->
            val spec = markdownInlineImageSpec(
                destination = image.destination.orEmpty(),
                alt = "",
                ordinal = ordinal,
                hubMediaUrl = hubResolver,
                hasAuthedLoader = true,
            )
            ids.add(spec?.id)
        }
        return ids
    }

    /** Depth-first document-order image collection, like `appendInlineChildren`. */
    private fun collectImages(root: Node): List<Image> {
        val images = mutableListOf<Image>()
        fun walk(from: Node?) {
            var child = from?.firstChild
            while (child != null) {
                if (child is Image) images.add(child)
                walk(child)
                child = child.next
            }
        }
        walk(root)
        return images
    }
}
