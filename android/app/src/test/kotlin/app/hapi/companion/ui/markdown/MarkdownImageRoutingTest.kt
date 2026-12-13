package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * Image src routing mirrors the web's `classifyTarget` /
 * `resolveMarkdownFileImage` (`web/src/lib/markdown-file-assets.ts`) with the
 * chat message as the containing "file" (`.hapi-chat-message.md`) and the
 * session workspace as the containment root:
 *
 * - `#…` / `?…` → not an image (web: anchor → inert text fallback);
 * - `//host/x.png` → cross-origin remote image on the page scheme (https);
 * - `https?://…` (any case) → remote image, cleartext upgraded like a browser;
 * - deny-listed / custom schemes → not an image;
 * - known in-app SPA hrefs (`/settings`, `/sessions/<id>`) → not an image;
 * - relative paths with a known image extension → workspace file, read through
 *   the session file API (`chart.png`, `docs/shot.png`, `./a/../b.png`);
 * - absolute `/abs/x.png` → workspace file only inside the workspace.
 */
class MarkdownImageRoutingTest {

    private val ws = "/home/me/project"

    @Test
    fun `relative image paths are workspace files read through the session file api`() {
        assertEquals(MarkdownImageSrc.SessionFile("chart.png"), resolveMarkdownImageSrc("chart.png", ws))
        assertEquals(MarkdownImageSrc.SessionFile("docs/shot.png"), resolveMarkdownImageSrc("docs/shot.png", ws))
        assertEquals(MarkdownImageSrc.SessionFile("b.png"), resolveMarkdownImageSrc("./a/../b.png", ws))
        // Trailing #fragment / ?query are stripped before classification (web stripHrefMeta).
        assertEquals(MarkdownImageSrc.SessionFile("chart.png"), resolveMarkdownImageSrc("chart.png?v=2#top", ws))
        // Percent-encoded spaces decode to the real workspace path (web decodeHref).
        assertEquals(MarkdownImageSrc.SessionFile("my shot.png"), resolveMarkdownImageSrc("my%20shot.png", ws))
        // Literal non-BMP surrogate pairs stay intact alongside percent escapes.
        assertEquals(MarkdownImageSrc.SessionFile("📈 chart.png"), resolveMarkdownImageSrc("📈%20chart.png", ws))
        assertEquals(MarkdownImageSrc.SessionFile("docs/📈 2026.png"), resolveMarkdownImageSrc("docs/%F0%9F%93%88%202026.png", ws))
        // Malformed percent escapes return null instead of guessing.
        assertNull(resolveMarkdownImageSrc("bad%2G.png", ws))
        assertNull(resolveMarkdownImageSrc("bad%2.png", ws))
        // Extension check is case-insensitive; the path keeps its case.
        assertEquals(MarkdownImageSrc.SessionFile("IMG.PNG"), resolveMarkdownImageSrc("IMG.PNG", ws))
    }

    @Test
    fun `relative image paths degrade without a live session file reader`() {
        // Previews/tests: no reader means no way to fetch bytes, so the image
        // falls back to text (web: `!api || !sessionId` → failed → fallback).
        assertNull(resolveMarkdownImageSrc("chart.png", ws, canReadSessionFile = false))
    }

    @Test
    fun `non-image relative targets fall back to text like the web`() {
        // Fragment / query only.
        assertNull(resolveMarkdownImageSrc("#top", ws))
        assertNull(resolveMarkdownImageSrc("?x=1", ws))
        // Unknown extension (web: no known file extension and no image MIME → inert).
        assertNull(resolveMarkdownImageSrc("chart", ws))
        assertNull(resolveMarkdownImageSrc("docs/plot.xyz", ws))
        // Tilde paths are inert on the web.
        assertNull(resolveMarkdownImageSrc("~/shot.png", ws))
        // Known SPA routes are anchors on the web, never images.
        assertNull(resolveMarkdownImageSrc("/settings", ws))
        assertNull(resolveMarkdownImageSrc("/sessions/abc", ws))
        // `..` escaping the workspace root is inert.
        assertNull(resolveMarkdownImageSrc("../../etc/passwd.png", ws))
        // No extension → not an image even under an api-looking path.
        assertNull(resolveMarkdownImageSrc("/api/sessions/s1/generated-images/g1", ws))
    }

    @Test
    fun `absolute image paths are workspace files only inside the workspace`() {
        assertEquals(MarkdownImageSrc.SessionFile("/home/me/project/out/plot.png"), resolveMarkdownImageSrc("/home/me/project/out/plot.png", ws))
        assertNull(resolveMarkdownImageSrc("/etc/passwd.png", ws))
        assertNull(resolveMarkdownImageSrc("/home/me/project/../secret.png", ws))
        // Without a workspace nothing absolute can be containment-checked (web: inert).
        assertNull(resolveMarkdownImageSrc("/home/me/project/out/plot.png", null))
    }

    @Test
    fun `protocol-relative srcs are cross-origin remote images on https`() {
        assertEquals(MarkdownImageSrc.Absolute("https://cdn.example.com/x.png"), resolveMarkdownImageSrc("//cdn.example.com/x.png", ws))
    }

    @Test
    fun `denied and unrenderable schemes never become images`() {
        assertNull(resolveMarkdownImageSrc("data:image/png;base64,AAAA", ws))
        assertNull(resolveMarkdownImageSrc("java\nscript:alert(1)", ws))
        assertNull(resolveMarkdownImageSrc("java%0Ascript:alert(1)", ws))
        assertNull(resolveMarkdownImageSrc("file:///etc/logo.png", ws))
        assertNull(resolveMarkdownImageSrc("mailto:a@b.example", ws))
        assertNull(resolveMarkdownImageSrc("vscode://file/a.png", ws))
        assertNull(resolveMarkdownImageSrc("C:/win/path.png", ws))
        assertNull(resolveMarkdownImageSrc("   ", ws))
        assertNull(resolveMarkdownImageSrc("", ws))
    }

    @Test
    fun `spec carries the session file target for the fetcher`() {
        val spec = markdownInlineImageSpec("chart.png", "chart", 3, workspacePath = ws, canReadSessionFile = true)
        assertEquals("hapi-md-img:3", spec?.id)
        assertEquals("chart.png", spec?.path)
        assertEquals(null, spec?.url)
        assertEquals(false, spec?.remote)

        val remote = markdownInlineImageSpec("//cdn.example.com/x.png", "x", 4, workspacePath = ws)
        assertEquals("https://cdn.example.com/x.png", remote?.url)
        assertEquals(null, remote?.path)
        assertEquals(true, remote?.remote)
    }
}
