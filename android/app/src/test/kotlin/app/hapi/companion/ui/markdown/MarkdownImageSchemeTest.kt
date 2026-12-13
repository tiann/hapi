package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Remote srcs must reach Coil in the exact shape its `HttpUriFetcher` accepts:
 * the scheme is compared literally against "http"/"https", so a mixed-case
 * scheme (`HTTPS://…`) is not fetchable at all; and the manifest forbids
 * cleartext (`usesCleartextTraffic="false"`), so `http:` is upgraded the way
 * a browser loads mixed content on an https page.
 */
class MarkdownImageSchemeTest {
    private val ws = "/home/me/project"

    @Test
    fun `absolute srcs normalize the scheme for Coil and upgrade cleartext`() {
        // Coil's HttpUriFetcher matches the scheme literally ("http"/"https"), so a
        // mixed-case scheme must be lowered before it reaches the loader.
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/a.png"), resolveMarkdownImageSrc("HTTPS://example.com/a.png", ws))
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/b.png"), resolveMarkdownImageSrc("HtTpS://example.com/b.png", ws))
        // Cleartext is blocked by the manifest (usesCleartextTraffic=false) exactly
        // like a browser upgrades mixed content; web pages are https, so the
        // browser fetches http images as https.
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/c.png"), resolveMarkdownImageSrc("http://example.com/c.png", ws))
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/d.png"), resolveMarkdownImageSrc("HTTP://example.com/d.png", ws))
        // Path, query and case after the scheme are untouched.
        assertEquals(MarkdownImageSrc.Absolute("https://example.com/A/b.PNG?x=1#f"), resolveMarkdownImageSrc("http://example.com/A/b.PNG?x=1#f", ws))
    }

}
