package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DisplayLinksHrefTest {
    @Test
    fun acceptsPathBracketsLikeWhatwgUrl() {
        assertTrue(isDisplayableHttpHref("https://example.com/reports/[draft].pdf"))
    }

    @Test
    fun acceptsUnescapedSpacesLikeWeb() {
        assertTrue(isDisplayableHttpHref("https://example.com/report Q3.pdf"))
    }

    @Test
    fun rejectsJavascriptScheme() {
        assertFalse(isDisplayableHttpHref("javascript:alert(1)"))
    }
}
