package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The rules of the "always allow" set (web `markdown-text.tsx`'s
 * `useAllowedSchemes`, `isAllowed` and `allow`): a chosen scheme stands in
 * for the confirmation and nothing else.
 */
class HrefPolicyAlwaysAllowedTest {

    @Test
    fun `a chosen scheme answers the custom-scheme confirm with a direct open`() {
        assertTrue(HrefPolicy.isAlwaysAllowed("vscode", setOf("vscode")))
        assertTrue(HrefPolicy.isAlwaysAllowed("Cursor", setOf("cursor")), "compared without regard to case, as the web's lowercased set is")
    }

    @Test
    fun `a deny-listed scheme is never always allowed, whatever a store holds`() {
        for (denied in listOf("javascript", "data", "vbscript", "file")) {
            assertFalse(HrefPolicy.isAlwaysAllowed(denied, setOf(denied, "javascript")), denied)
            assertFalse(HrefPolicy.isAlwaysAllowable(denied), denied)
        }
        // And the classification itself is untouched: such a link is blocked before the set is read.
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("javascript:alert(1)"))
        assertEquals(HrefDecision.ConfirmFirst("vscode"), HrefPolicy.classify("vscode://file/x"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("https://example.com"))
    }

    @Test
    fun `only a scheme name may be chosen`() {
        assertFalse(HrefPolicy.isAlwaysAllowable("1abc"))
        assertFalse(HrefPolicy.isAlwaysAllowable("vs code"))
        assertFalse(HrefPolicy.isAlwaysAllowable(""))
        assertTrue(HrefPolicy.isAlwaysAllowable("ms-excel"))
        assertTrue(HrefPolicy.isAlwaysAllowable("com.appraven"))
        assertFalse(HrefPolicy.isAlwaysAllowed("vscode", setOf("VSCODE ")))
    }

    @Test
    fun `a stored set is sanitised as it is read`() {
        assertEquals(
            setOf("vscode", "cursor"),
            HrefPolicy.sanitiseAllowedSchemes(setOf("vscode", "Cursor", "javascript", "1bad", "file")),
        )
        assertTrue(HrefPolicy.isDeniedScheme("JavaScript"))
    }
}
