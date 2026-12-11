package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DisplayLinksHrefTest {
    @Test
    fun rejectsUnencodedPathBrackets() {
        assertFalse(isDisplayableHttpHref("https://example.com/reports/[draft].pdf"))
        assertTrue(isDisplayableHttpHref("https://example.com/reports/%5Bdraft%5D.pdf"))
    }

    @Test
    fun acceptsBracketedIpv6Hosts() {
        assertTrue(isDisplayableHttpHref("http://[2001:db8::1]:3000/report"))
        assertTrue(isDisplayableHttpHref("http://[::1]/"))
        assertFalse(isDisplayableHttpHref("http://[2001:db8::1]:3000/reports/[draft].pdf"))
    }

    @Test
    fun acceptsUnescapedSpacesLikeWeb() {
        assertTrue(isDisplayableHttpHref("https://example.com/report Q3.pdf"))
    }

    @Test
    fun keepsTrailingNonBreakingSpaceDisplayable() {
        assertTrue(isDisplayableHttpHref("https://example.com/report\u00A0"))
        assertTrue(isDisplayableHttpHref("  https://example.com/report\u00A0  "))
    }

    @Test
    fun rejectsJavascriptScheme() {
        assertFalse(isDisplayableHttpHref("javascript:alert(1)"))
    }

    @Test
    fun rejectsAsciiControlsInHref() {
        // WHATWG would strip the tab from the port; java.net.URL rejects it.
        assertFalse(isDisplayableHttpHref("https://example.com:8\t0/path"))
        assertFalse(isDisplayableHttpHref("https://example.com/a\nb"))
        assertFalse(isDisplayableHttpHref("https://example.com/path\u0085"))
    }

    @Test
    fun rejectsSameSchemeRelativeWithoutAuthority() {
        assertFalse(isDisplayableHttpHref("https:example.com/report"))
    }

    @Test
    fun rejectsEmptyAuthorityExtraSlash() {
        assertFalse(isDisplayableHttpHref("https:///example.com/report"))
    }

    @Test
    fun rejectsMultiAtAuthoritiesThatAndroidCannotHostParse() {
        assertFalse(isDisplayableHttpHref("https://alex@example.net@example.com/report"))
        // Space inside authority must not truncate the multi-@ check.
        assertFalse(isDisplayableHttpHref("https://user name@realm@example.com/report"))
        // Single userinfo @ remains valid.
        assertTrue(isDisplayableHttpHref("https://user:pass@example.com/report"))
        assertTrue(isDisplayableHttpHref("https://example.com/report Q3.pdf"))
    }

    @Test
    fun rejectsRawBackslashInPath() {
        assertFalse(isDisplayableHttpHref("https://example.com/reports\\q3.pdf"))
    }

    @Test
    fun rejectsIncompletePercentEscapes() {
        assertFalse(isDisplayableHttpHref("https://example.com/reports/100% done"))
        assertFalse(isDisplayableHttpHref("https://example.com/reports/100%"))
        assertFalse(isDisplayableHttpHref("https://example.com/reports/%2"))
        assertFalse(isDisplayableHttpHref("https://example.com/reports/%zz"))
        assertTrue(isDisplayableHttpHref("https://example.com/reports/%5Bdraft%5D.pdf"))
    }

    @Test
    fun rejectsRawQueryBraces() {
        assertFalse(isDisplayableHttpHref("http://example.com/?q={summary}"))
        assertTrue(isDisplayableHttpHref("http://example.com/?q=%7Bsummary%7D"))
        assertFalse(isDisplayableHttpHref("https://example.com/path/{id}"))
        assertTrue(isDisplayableHttpHref("https://example.com/path/%7Bid%7D"))
    }

    @Test
    fun rejectsRawQueryPipesAndDelims() {
        assertFalse(isDisplayableHttpHref("http://example.com/?fields=title|author"))
        assertTrue(isDisplayableHttpHref("http://example.com/?fields=title%7Cauthor"))
        assertFalse(isDisplayableHttpHref("http://example.com/?q=a^b"))
        assertTrue(isDisplayableHttpHref("http://example.com/?q=a%5Eb"))
    }
}
