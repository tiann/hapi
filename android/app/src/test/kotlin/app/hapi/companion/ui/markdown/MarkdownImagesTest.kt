package app.hapi.companion.ui.markdown

import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.ui.theme.HapiLightExtendedColors
import app.hapi.protocol.markdown.MarkdownTransforms
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import coil.ImageLoader
import org.commonmark.node.Image
import org.commonmark.node.Node
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class MarkdownImagesTest {
    /** Coil needs an Android context; nothing here decodes, so a bare loader is enough. */
    private val fakeImageLoader: ImageLoader by lazy {
        ImageLoader(androidx.test.core.app.ApplicationProvider.getApplicationContext())
    }

    private val workspace = "/home/me/project"

    // ── src routing (web `classifyTarget` parity; the full matrix lives in
    //    MarkdownImageRoutingTest) ────────────────────────────────────────────

    @Test
    fun `scheme-less srcs with an image extension are workspace files`() {
        assertEquals(MarkdownImageSrc.SessionFile("assets/shot.png"), resolveMarkdownImageSrc("assets/shot.png", workspace))
        // Protocol-relative srcs are cross-origin remote images on the page scheme.
        assertEquals(MarkdownImageSrc.Absolute("https://cdn.example.com/x.png"), resolveMarkdownImageSrc("//cdn.example.com/x.png", workspace))
    }

    @Test
    fun `http and https srcs are absolute loadable images`() {
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/a.png"), resolveMarkdownImageSrc("https://example.com/a.png", workspace))
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/b.webp?x=1"), resolveMarkdownImageSrc("http://example.com/b.webp?x=1", workspace))
    }

    @Test
    fun `denied and unrenderable schemes degrade to the link fallback`() {
        // The web strips data: srcs (known upstream limitation); native matches.
        assertNull(resolveMarkdownImageSrc("data:image/png;base64,AAAA", workspace))
        assertNull(resolveMarkdownImageSrc("javascript:alert(1)", workspace))
        assertNull(resolveMarkdownImageSrc("vbscript:x", workspace))
        assertNull(resolveMarkdownImageSrc("file:///etc/logo.png", workspace))
        // A browser cannot render these as images either; native keeps today's
        // classified-link degradation instead of a broken image.
        assertNull(resolveMarkdownImageSrc("mailto:a@b.example", workspace))
        assertNull(resolveMarkdownImageSrc("vscode://file/a.png", workspace))
        assertNull(resolveMarkdownImageSrc("C:/win/path.png", workspace))
        assertNull(resolveMarkdownImageSrc("   ", workspace))
        assertNull(resolveMarkdownImageSrc("", workspace))
        // Anchors and extension-less targets are not images (web: inert text).
        assertNull(resolveMarkdownImageSrc("#fragment", workspace))
        assertNull(resolveMarkdownImageSrc("/api/sessions/s1/generated-images/g1", workspace))
    }

    @Test
    fun `percent-encoded and control-character scheme bypasses are unwrapped`() {
        // A literal colon with obfuscation still unwraps to a denied scheme.
        assertNull(resolveMarkdownImageSrc("java\nscript:alert(1)", workspace))
        assertNull(resolveMarkdownImageSrc("java%0Ascript:alert(1)", workspace))
        // A src with NO literal colon (the %253A stays decoded to %3A) is a
        // scheme-less path with no image extension → link fallback, never a fetch.
        assertNull(resolveMarkdownImageSrc("javascript%253Aalert(1)", workspace))
    }

    // ── spec building (inline vs fallback decision) ──────────────────────────

    @Test
    fun `absolute srcs render regardless of media availability`() {
        val spec = markdownInlineImageSpec("https://example.com/a.png", "alt text", 0)
        assertEquals("hapi-md-img:0", spec?.id)
        assertEquals("https://example.com/a.png", spec?.url)
        assertEquals(true, spec?.remote)
    }

    @Test
    fun `relative srcs need the session file reader and absolute ones also need the workspace`() {
        // No reader (previews, tests): nothing could fetch the bytes → link.
        assertNull(markdownInlineImageSpec("chart.png", "a", 0, workspacePath = workspace, canReadSessionFile = false))
        // A relative path needs no containment root; an absolute one does.
        val spec = markdownInlineImageSpec("chart.png", "a", 1, workspacePath = null, canReadSessionFile = true)
        assertEquals("hapi-md-img:1", spec?.id)
        assertEquals("chart.png", spec?.path)
        assertEquals(false, spec?.remote)
        assertNull(markdownInlineImageSpec("/home/me/project/chart.png", "a", 2, workspacePath = null, canReadSessionFile = true))
        assertEquals(
            "/home/me/project/chart.png",
            markdownInlineImageSpec("/home/me/project/chart.png", "a", 3, workspacePath = workspace, canReadSessionFile = true)?.path,
        )
    }

    @Test
    fun `denied srcs never produce a spec`() {
        assertNull(markdownInlineImageSpec("data:image/png;base64,AAAA", "a", 0, workspacePath = workspace, canReadSessionFile = true))
    }

    // ── alt extraction ────────────────────────────────────────────────────────

    @Test
    fun `alt text collects nested inline literals`() {
        assertEquals("shot of the bug", imageAltText(onlyImage("![*shot* of the `bug`](u)")))
        assertEquals("", imageAltText(onlyImage("![](u)")))
    }

    // ── placeholder key uniqueness and stability (production walker) ─────────

    @Test
    fun `image placeholder ids are unique per span and stable across parses`() {
        val text = "before ![one](https://a/1.png) middle ![two](assets/2.png) ![three](https://a/3.png) after"
        val first = walk(text, canReadSessionFile = true)
        val second = walk(text, canReadSessionFile = true)
        assertEquals(listOf("hapi-md-img:0", "hapi-md-img:1", "hapi-md-img:2"), first.renderedIds)
        assertEquals(first.renderedIds, second.renderedIds)
        assertEquals(first.renderedIds, first.placeholderIds)
        assertEquals(first.renderedIds.size, first.renderedIds.toSet().size)
    }

    @Test
    fun `ordinals count every image node so degraded images never shift later ids`() {
        val text = "![denied](data:image/png;base64,AA) ![kept](https://a/1.png)"
        val first = walk(text, canReadSessionFile = true)
        // The denied image consumes ordinal 0 and renders as the link fallback;
        // the kept one stays at ordinal 1 in both parses.
        assertEquals(listOf("hapi-md-img:1"), first.renderedIds)
        assertEquals(listOf("hapi-md-img:1"), first.placeholderIds)
        assertEquals("denied", first.fallbackLabels.single())
        assertEquals(first.renderedIds, walk(text, canReadSessionFile = true).renderedIds)
    }

    @Test
    fun `degraded images render the alt as an inert link and never a placeholder`() {
        val result = walk("see ![chart](chart.png) and ![top](#top)")
        // No workspace/reader in this walk: the relative src degrades too.
        assertTrue(result.renderedIds.isEmpty())
        assertEquals(listOf("chart", "top"), result.fallbackLabels)
    }

    // ── intrinsic-safe boundary math ──────────────────────────────────────────

    @Test
    fun `span width intrinsics reserve the unbounded box per image`() {
        val density = Density(1f)
        assertEquals(320, intrinsicImageSpanWidthPx(1, density))
        assertEquals(640, intrinsicImageSpanWidthPx(2, density))
        // Scales with density like every other px conversion.
        assertEquals(480, intrinsicImageSpanWidthPx(1, Density(1.5f)))
    }

    @Test
    fun `span height intrinsics keep the fixed aspect and cap at the unbounded width`() {
        val density = Density(1f)
        // Available width below the cap reserves aspect × that width, rounded up.
        assertEquals(75, intrinsicImageSpanHeightPx(100, 1, density))
        assertEquals(76, intrinsicImageSpanHeightPx(101, 1, density))
        // Per image, summed.
        assertEquals(150, intrinsicImageSpanHeightPx(100, 2, density))
        // Wider or unbounded containers cap the box at the unbounded fallback.
        assertEquals(240, intrinsicImageSpanHeightPx(1000, 1, density))
        assertEquals(240, intrinsicImageSpanHeightPx(Constraints.Infinity, 1, density))
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    private fun onlyImage(markdown: String): Image {
        val doc = MarkdownTransforms.parse(markdown)
        val images = collectImages(doc)
        assertEquals(1, images.size, "expected exactly one image in: $markdown")
        return images.first()
    }

    /**
     * Drive the production walker ([InlineContext] + [appendInlineChildren]) over
     * the document's top-level paragraphs, exactly as `MarkdownInlineText` does,
     * and collect what it produced: rendered spec ids, placeholder ids present on
     * the AnnotatedString, and the alt labels of images that degraded to links.
     */
    private fun walk(
        text: String,
        workspacePath: String? = null,
        canReadSessionFile: Boolean = false,
    ): WalkResult {
        val doc = MarkdownTransforms.parse(text)
        val ctx = InlineContext(
            colors = HapiLightExtendedColors,
            handler = NoOpMarkdownLinkHandler,
            media = ChatMedia(
                imageLoader = null,
                generatedImageUrl = { null },
                sessionFileImageLoader = if (canReadSessionFile) fakeImageLoader else null,
                sessionId = if (canReadSessionFile) "s1" else null,
                workspacePath = { workspacePath },
            ),
        )
        val annotated = buildAnnotatedString { appendInlineChildren(doc, ctx, insideLink = false) }
        val placeholderIds = annotated.getStringAnnotations(0, annotated.length)
            .filter { it.item.startsWith(INLINE_IMAGE_ID_PREFIX) }
            .map { it.item }
        val fallbackLabels = ctx.degradedImageAlts.toList()
        return WalkResult(ctx.images.map { it.id }, placeholderIds, fallbackLabels)
    }

    private data class WalkResult(
        val renderedIds: List<String>,
        val placeholderIds: List<String>,
        val fallbackLabels: List<String>,
    )

    /** Depth-first document-order image collection (test helper for alt text). */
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
