package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HrefPolicyTest {

    @Test
    fun `iana safe schemes are allowed`() {
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("https://example.com/a"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("HTTPS://EXAMPLE.COM"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("http://10.0.0.2:3006"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("mailto:a@b.c"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("ircs://irc.libera.chat/kotlin"))
        assertEquals(HrefDecision.Allowed, HrefPolicy.classify("xmpp:user@host"))
    }

    @Test
    fun `deny-listed schemes are blocked`() {
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("javascript:alert(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("JaVaScRiPt:alert(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("data:text/html;base64,PGI+"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("vbscript:msgbox(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("file:///etc/passwd"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("intent://scan/#Intent;scheme=zxing;end"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("content://contacts/people/1"))
    }

    @Test
    fun `scheme obfuscation bypasses are caught`() {
        // Control characters and whitespace inside the scheme are stripped the
        // way platform URL dispatch does.
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("java\nscript:alert(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("\tjavascript:alert(1)"))
        // Single- and double-percent-encoded separators.
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("javascript%3Aalert(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("javascript%253Aalert(1)"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("%6A%61vascript:alert(1)"))
    }

    @Test
    fun `custom schemes require confirmation`() {
        assertEquals(HrefDecision.ConfirmFirst("vscode"), HrefPolicy.classify("vscode://file/a.ts"))
        assertEquals(HrefDecision.ConfirmFirst("obsidian"), HrefPolicy.classify("obsidian://open?vault=x"))
        assertEquals(HrefDecision.ConfirmFirst("slack"), HrefPolicy.classify("slack://channel?id=1"))
    }

    @Test
    fun `scheme-less targets that are no app page are inert`() {
        // Unknown paths, anchors, and protocol-relative URLs from the web
        // policy all fail closed (workspace files are handled by
        // rewriteExplicitLinkTarget before classify is consulted).
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify(""))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("/settings/nope"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("docs/a.md"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("#anchor"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("//example.com/x"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("/path:12"))
    }

    @Test
    fun `known SPA settings pages navigate to their native routes`() {
        // Web `STATIC_SPA_PATHS` -> `Routes` (`Navigation.kt`).
        assertEquals(HrefDecision.Navigate("home"), HrefPolicy.classify("/"))
        assertEquals(HrefDecision.Navigate("home"), HrefPolicy.classify("/sessions"))
        assertEquals(HrefDecision.Navigate("browse"), HrefPolicy.classify("/browse"))
        assertEquals(HrefDecision.Navigate("home"), HrefPolicy.classify("/share"))
        assertEquals(HrefDecision.Navigate("settings"), HrefPolicy.classify("/settings"))
        assertEquals(HrefDecision.Navigate("settings/general"), HrefPolicy.classify("/settings/general"))
        assertEquals(HrefDecision.Navigate("settings/display"), HrefPolicy.classify("/settings/display"))
        assertEquals(HrefDecision.Navigate("settings/chat"), HrefPolicy.classify("/settings/chat"))
        assertEquals(HrefDecision.Navigate("settings/shortcuts"), HrefPolicy.classify("/settings/shortcuts"))
        assertEquals(HrefDecision.Navigate("settings/machines"), HrefPolicy.classify("/settings/machines"))
        assertEquals(HrefDecision.Navigate("settings/models"), HrefPolicy.classify("/settings/models"))
        assertEquals(HrefDecision.Navigate("settings/passkeys"), HrefPolicy.classify("/settings/passkeys"))
        assertEquals(HrefDecision.Navigate("settings/about"), HrefPolicy.classify("/settings/about"))
        assertEquals(HrefDecision.Navigate("settings/storage"), HrefPolicy.classify("/settings/storage"))
        assertEquals(HrefDecision.Navigate("settings/usage"), HrefPolicy.classify("/settings/usage"))
        // Trailing slashes and surrounding whitespace are the same page.
        assertEquals(HrefDecision.Navigate("settings/chat"), HrefPolicy.classify("  /settings/chat/  "))
    }

    @Test
    fun `voice sub-pages degrade to the voice page`() {
        // The web has separate `voices`/`advanced` routes; here they are
        // sections of the voice page, so the link lands there.
        assertEquals(HrefDecision.Navigate("settings/voice"), HrefPolicy.classify("/settings/voice"))
        assertEquals(HrefDecision.Navigate("settings/voice"), HrefPolicy.classify("/settings/voice/voices"))
        assertEquals(HrefDecision.Navigate("settings/voice"), HrefPolicy.classify("/settings/voice/advanced"))
    }

    @Test
    fun `session SPA paths navigate to the session pages`() {
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123"))
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123/"))
        assertEquals(HrefDecision.Navigate("chat/abc-123/files"), HrefPolicy.classify("/sessions/abc-123/files"))
        // `file` needs the path query the web route reads: the browser it
        // came from is the best native page for the bare path.
        assertEquals(HrefDecision.Navigate("chat/abc-123/files"), HrefPolicy.classify("/sessions/abc-123/file"))
        assertEquals(HrefDecision.Navigate("chat/abc-123/terminal"), HrefPolicy.classify("/sessions/abc-123/terminal"))
        // Query and fragment are stripped first (web `splitHrefMeta`), so the
        // same page is still reached.
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123?messageId=x"))
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123#top"))
        assertEquals(HrefDecision.Navigate("chat/abc-123/files"), HrefPolicy.classify("/sessions/abc-123/files?path=a"))
        // Unknown children stay inert, and so does a path-escaped id.
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("/sessions/abc-123/scratchlist"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("/sessions/a%2Fb"))
    }

    @Test
    fun `splitHrefMeta cuts at the first query or fragment`() {
        assertEquals("/a/b" to "", HrefPolicy.splitHrefMeta("/a/b"))
        assertEquals("/a/b" to "?x=1", HrefPolicy.splitHrefMeta("/a/b?x=1"))
        assertEquals("/a/b" to "#top", HrefPolicy.splitHrefMeta("/a/b#top"))
        assertEquals("/a/b" to "?x#y", HrefPolicy.splitHrefMeta("/a/b?x#y"))
        assertEquals("/a/b" to "#y?x", HrefPolicy.splitHrefMeta("/a/b#y?x"))
        assertEquals("" to "", HrefPolicy.splitHrefMeta(""))
    }

    @Test
    fun `windows drive paths are never custom schemes`() {
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("C:\\Users\\a\\b.ts"))
        assertEquals(HrefDecision.Blocked, HrefPolicy.classify("c:/work/b.ts"))
    }

    @Test
    fun `hasScheme distinguishes schemes from path colons`() {
        assertTrue(HrefPolicy.hasScheme("mailto:a@b.c"))
        assertTrue(HrefPolicy.hasScheme("vscode://file/a"))
        assertFalse(HrefPolicy.hasScheme("docs/a.md"))
        assertFalse(HrefPolicy.hasScheme("/path:12"))
        assertFalse(HrefPolicy.hasScheme("#section"))
        assertFalse(HrefPolicy.hasScheme(":oops"))
    }

    @Test
    fun `normalizedScheme survives malformed escapes`() {
        // Invalid escape: decoding fails, the raw value is classified as-is
        // (matches the web try/catch-break loop).
        assertEquals("https", HrefPolicy.normalizedScheme("https://a%ZZb"))
    }

    // ------------------------------------------------------------ P6y --
    //
    // A deep link's search survives onto the native route: web
    // `sessionDetailRoute`'s `validateSearch` reads `sidebar`, the message
    // target and a pending request from the URL, and a link that dropped them
    // landed on the conversation's tail with the rail back open.

    @Test
    fun `session deep links keep the chat search`() {
        assertEquals(
            HrefDecision.Navigate(
                "chat/abc-123?messageId=m1&messageQuery=hello%20world&pendingRequestId=q1&sidebar=hidden",
            ),
            HrefPolicy.classify("/sessions/abc-123?messageId=m1&messageQuery=hello%20world&pendingRequestId=q1&sidebar=hidden"),
        )
        // A permission card alone is a target too (web `pendingRequestId`).
        assertEquals(
            HrefDecision.Navigate("chat/abc-123?pendingRequestId=q1"),
            HrefPolicy.classify("/sessions/abc-123?pendingRequestId=q1"),
        )
        // The rail folds for the page the link names, whatever child it is.
        assertEquals(
            HrefDecision.Navigate("chat/abc-123/files?sidebar=hidden"),
            HrefPolicy.classify("/sessions/abc-123/files?sidebar=hidden"),
        )
        assertEquals(
            HrefDecision.Navigate("chat/abc-123/terminal?sidebar=hidden"),
            HrefPolicy.classify("/sessions/abc-123/terminal?sidebar=hidden"),
        )
        // A fragment rides along in the suffix and contributes nothing: the
        // native chat route has no fragment, and the page is the same one.
        assertEquals(
            HrefDecision.Navigate("chat/abc-123?messageId=m1&messageQuery=q"),
            HrefPolicy.classify("/sessions/abc-123?messageId=m1&messageQuery=q#tail"),
        )
    }

    @Test
    fun `half a message target is no target`() {
        // Web `normalizeMessageSearchTarget` needs both halves; one alone
        // locates nothing, so it is dropped rather than navigated with.
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123?messageId=m1"))
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123?messageQuery=q"))
        assertEquals(HrefDecision.Navigate("chat/abc-123"), HrefPolicy.classify("/sessions/abc-123?messageId=&messageQuery=q"))
    }

    @Test
    fun `a file link opens that file with its diff side and line`() {
        val encoded = encodeFilePath("src/a b.md")
        assertEquals(
            HrefDecision.Navigate("chat/abc-123/file?path=$encoded&staged=true&mode=diff&line=12"),
            HrefPolicy.classify("/sessions/abc-123/file?path=src/a%20b.md&staged=true&mode=diff&line=12"),
        )
        // No path: the web route has nothing to open, so the browser stands in.
        assertEquals(HrefDecision.Navigate("chat/abc-123/files"), HrefPolicy.classify("/sessions/abc-123/file"))
        assertEquals(HrefDecision.Navigate("chat/abc-123/files"), HrefPolicy.classify("/sessions/abc-123/file?staged=false"))
    }

    @Test
    fun `static pages carry no session search`() {
        // The settings pages have a rail of their own and the session list
        // always shows one, so nothing is invented for them.
        assertEquals(HrefDecision.Navigate("settings/chat"), HrefPolicy.classify("/settings/chat?sidebar=hidden"))
        assertEquals(HrefDecision.Navigate("home"), HrefPolicy.classify("/sessions?sidebar=hidden"))
    }

    @Test
    fun `spaRoute stays the bare route`() {
        // Callers that only need the page (`HrefPolicy.spaRoute`) keep the
        // old spelling; the search lives on the destination.
        assertEquals("chat/abc-123", HrefPolicy.spaRoute("/sessions/abc-123?messageId=m1&messageQuery=q&sidebar=hidden"))
        assertEquals("chat/abc-123/files", HrefPolicy.spaRoute("/sessions/abc-123/files?sidebar=hidden"))
        assertEquals(
            "chat/abc-123?messageId=m1&messageQuery=q",
            HrefPolicy.spaDestination("/sessions/abc-123?messageId=m1&messageQuery=q")?.target,
        )
        assertEquals(null, HrefPolicy.spaDestination("/sessions/a%2Fb"))
    }

    @Test
    fun `query values round trip through the encoder`() {
        // Spaces, `&`, `=` and `#` inside a message query must survive the
        // navigation argument parser (percent-encoded, decoded on the way in).
        val href = "/sessions/abc-123?messageId=m1&messageQuery=a%26b%3Dc%23d%20e&sidebar=hidden"
        val destination = HrefPolicy.spaDestination(href)
        assertEquals("a&b=c#d e", destination?.messageQuery)
        assertEquals("chat/abc-123?messageId=m1&messageQuery=a%26b%3Dc%23d%20e&sidebar=hidden", destination?.target)
    }
}
