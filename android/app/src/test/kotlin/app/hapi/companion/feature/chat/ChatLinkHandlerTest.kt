package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ChatLinkHandlerTest {
    @Test
    fun keepsTrailingEmSpaceInTheIntentUri() {
        val href = "https://example.com/report\u2003"
        val encoded = encodeDisplayLinkHrefForIntent(href)
        val intentUri = normalizeHttpSchemeForIntent(encoded)
        assertEquals("https://example.com/report%E2%80%83", intentUri)
        assertTrue(intentUri.endsWith("%E2%80%83"))
    }

    @Test
    fun schemeNormalizationKeepsTrailingUnicodeWhitespace() {
        val href = "HTTPS://example.com/report\u2003"
        assertEquals("https://example.com/report\u2003", normalizeHttpSchemeForIntent(href))
    }
}
