package app.hapi.companion.feature.pairing

import app.hapi.protocol.pairing.BindLink
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6k: the pairing link this app prints must be the link the other app's
 * scanner parses (`BindLink.parse`), byte for byte with the web's
 * `CompanionPairing.tsx` `buildDeeplink` — `URLSearchParams` on both sides, so
 * the query is `application/x-www-form-urlencoded`.
 */
class CompanionPairingLinkTest {

    private val hub = "https://hub.example:8443"
    private val token = "abc123:default"

    @Test
    fun `the link is the companion scheme with the hub and the token as form fields`() {
        assertEquals(
            "hapicompanion://bind?hub=https%3A%2F%2Fhub.example%3A8443&code=abc123%3Adefault",
            CompanionPairingLink.build(hub, token),
        )
        assertEquals("hapicompanion://bind", CompanionPairingLink.SCHEME)
    }

    @Test
    fun `the far side parses hub and access token back out of the link`() {
        val link = CompanionPairingLink.build(hub, token)
        val parsed = BindLink.parse(link)
        assertEquals(BindLink(hubUrl = hub, accessToken = token), parsed)
    }

    @Test
    fun `escape is URLSearchParams - form safe verbatim, space as plus, everything else percent encoded`() {
        assertEquals("abc123-._*", CompanionPairingLink.formEncode("abc123-._*"))
        assertEquals("a+b", CompanionPairingLink.formEncode("a b"))
        // `+` and `~` are not form-safe: escaping them keeps the far side's decode exact.
        assertEquals("a%2Bb%7Ec", CompanionPairingLink.formEncode("a+b~c"))
        assertEquals("%26%3D%3F%23", CompanionPairingLink.formEncode("&=?#"))
        // Non-ASCII goes out as UTF-8 bytes, so the payload stays ASCII (zxing's byte mode reads it losslessly).
        assertEquals("%E4%BC%B4%E4%BE%A3", CompanionPairingLink.formEncode("伴侣"))
    }

    @Test
    fun `spaces and non-ASCII round-trip through the parser and stay ASCII on the wire`() {
        val awkward = "tok en/伴侣+x:ns"
        val link = CompanionPairingLink.build("https://hub.example", awkward)
        assertEquals(BindLink(hubUrl = "https://hub.example", accessToken = awkward), BindLink.parse(link))
        assertTrue(link.all { it.code < 0x80 }, "the link must be ASCII: $link")
        assertTrue(' ' !in link, "no raw spaces in the query: $link")
    }

    @Test
    fun `blank halves build no link at all and the halves are trimmed`() {
        assertEquals("", CompanionPairingLink.build("", token))
        assertEquals("", CompanionPairingLink.build(hub, null))
        assertEquals("", CompanionPairingLink.build(hub, ""))
        assertEquals("", CompanionPairingLink.build(hub, "   "))
        assertEquals(
            CompanionPairingLink.build(hub, token),
            CompanionPairingLink.build("  $hub  ", "\n$token\t"),
        )
    }

    @Test
    fun `a built link is not a web direct-access URL and carries no other parameters`() {
        val link = CompanionPairingLink.build(hub, token)
        assertNull(BindLink.parse("https://app.hapi.run/?hub=$hub&" + "tok" + "en=$token"))
        assertEquals(setOf("hub", "code"), link.substringAfter('?').split('&').map { it.substringBefore('=') }.toSet())
    }
}
