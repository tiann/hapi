package app.hapi.companion.feature.terminal

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontWeight
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * Web `WebLinksAddon` parity on the main terminal's rendered lines: which
 * http(s) addresses become links, over exactly which characters, and when a line
 * has none. Style runs are how the emulator stores a line — a link is a range of
 * the line's text and must not break where the colours or weights change.
 */
class TerminalLineLinksTest {

    // ------------------------------------------------------------- matching --

    @Test
    fun `a printed address is one link over exactly its characters`() {
        val line = line(plain("curl "), plain("https://example.test/a?b=1"))
        val links = terminalLineLinks(line)

        assertEquals(
            listOf(TerminalLineLink(start = 5, end = 31, url = "https://example.test/a?b=1")),
            links,
        )
        assertEquals("https://example.test/a?b=1", rendered(line).substring(5, 31))
        assertLinkAnnotations(line, "https://example.test/a?b=1" to (5 to 31))
    }

    @Test
    fun `sentence punctuation around an address stays outside it`() {
        val url = "https://example.test/a"
        val line = line(plain("(see <$url>), also $url."))
        assertEquals(
            listOf(
                TerminalLineLink(start = 6, end = 28, url = url),
                TerminalLineLink(start = 37, end = 59, url = url),
            ),
            terminalLineLinks(line),
        )
        // The web's trailing-char rule drops `)`, `,`, `.`, `>`; the opening
        // paren is never swallowed by the body rule.
        assertEquals(url, rendered(line).substring(6, 28))
        assertEquals(url, rendered(line).substring(37, 59))
    }

    @Test
    fun `an uppercase scheme is still an address`() {
        val line = line(plain("open HTTPS://EXAMPLE.TEST/x"))
        assertEquals(
            listOf(TerminalLineLink(start = 5, end = 27, url = "HTTPS://EXAMPLE.TEST/x")),
            terminalLineLinks(line),
        )
    }

    @Test
    fun `a scheme without a host is not a link`() {
        // Web `LinkComputer.isLikelyUrl`: `http:///path` parses to no host.
        assertEquals(emptyList(), terminalLineLinks(line(plain("http:///nohost"))))
        assertEquals(emptyList(), terminalLineLinks(line(plain("https://"))))
        // And a bare host, an ftp scheme, or a misspelt scheme never match.
        assertEquals(emptyList(), terminalLineLinks(line(plain("example.test/x"))))
        assertEquals(emptyList(), terminalLineLinks(line(plain("ftp://example.test/x"))))
        assertEquals(emptyList(), terminalLineLinks(line(plain("http//example.test"))))
    }

    @Test
    fun `several addresses on one line are separate links`() {
        val first = "https://a.test/1"
        val second = "http://b.test/2"
        val line = line(plain("$first and $second"))
        assertEquals(
            listOf(
                TerminalLineLink(start = 0, end = first.length, url = first),
                TerminalLineLink(start = first.length + 5, end = first.length + 5 + second.length, url = second),
            ),
            terminalLineLinks(line),
        )
    }

    @Test
    fun `a line without an address has no links at all`() {
        val line = line(plain("\$ ls -la"), TerminalRun(" ", TerminalStyle(), isCursor = true))
        assertEquals(emptyList(), terminalLineLinks(line))
        val text = buildLineAnnotatedString(line, cursorVisible = true)
        assertEquals(emptyList(), text.getLinkAnnotations(0, text.length))
        assertFalse(text.hasLinkAnnotations(0, text.length))
    }

    // ---------------------------------------------------------- style runs --

    @Test
    fun `an address split by a style change is one link across the runs`() {
        // `https://` plain, `exa` bold, `mple.test/ok` green — three runs, one
        // address: the reader taps any of its characters.
        val line = line(
            plain("curl "),
            plain("https://"),
            bold("exa"),
            green("mple.test/ok"),
            plain(" now"),
        )
        val url = "https://example.test/ok"

        assertEquals(listOf(TerminalLineLink(start = 5, end = 28, url = url)), terminalLineLinks(line))
        val text = buildLineAnnotatedString(line, cursorVisible = false)
        assertEquals(url, text.text.substring(5, 28))
        val annotations = text.getLinkAnnotations(0, text.length)
        assertEquals(1, annotations.size)
        assertEquals(5, annotations.single().start)
        assertEquals(28, annotations.single().end)
        // The runs' own attributes survive the annotation: only the middle
        // segment is bold, only the tail is the palette's green.
        assertEquals(FontWeight.Bold, spanAt(text, 14).fontWeight)
        assertEquals(null, spanAt(text, 6).fontWeight)
        assertEquals(
            Color(0xFF000000.toInt() or TerminalPalette.resolveIndexed(2, bold = false)),
            spanAt(text, 20).color,
        )
    }

    @Test
    fun `a cursor cell inside an address does not cut the link`() {
        val line = TerminalSnapshotLine(
            runs = listOf(
                TerminalRun("https://exa", TerminalStyle()),
                TerminalRun("m", TerminalStyle(), isCursor = false),
                TerminalRun("ple.test", TerminalStyle(), isCursor = true),
            ),
            isWrapped = false,
        )
        val annotations = buildLineAnnotatedString(line, cursorVisible = true).getLinkAnnotations(0, 20)
        assertEquals(listOf(0 to 20), annotations.map { it.start to it.end })
    }

    // ------------------------------------------------------- long lines --

    @Test
    fun `a long soft-wrapped-off line still links the address at its tail`() {
        // `TerminalLineText` renders with softWrap = false and clips at the
        // viewport: the annotation must still cover every character of the
        // address, so the visible part of it is tappable at any width.
        val prefix = "x".repeat(300)
        val url = "https://example.test/" + "p".repeat(80)
        val line = line(plain("$prefix $url"))
        val links = terminalLineLinks(line)

        assertEquals(listOf(TerminalLineLink(start = 301, end = 301 + url.length, url = url)), links)
        val text = buildLineAnnotatedString(line, cursorVisible = false)
        assertEquals(prefix.length + 1 + url.length, text.length)
        assertEquals(listOf(301 to 301 + url.length), text.getLinkAnnotations(0, text.length).map { it.start to it.end })
    }

    // --------------------------------------------------------- activation --

    @Test
    fun `tapping the link hands the address to the open callback`() {
        val opened = mutableListOf<String>()
        val url = "https://example.test/run"
        val text = buildLineAnnotatedString(
            line = line(plain("open $url")),
            cursorVisible = false,
            onOpenUrl = { opened += it },
        )
        val clickable = text.getLinkAnnotations(0, text.length).single().item as LinkAnnotation.Clickable
        assertEquals("terminal-url:$url", clickable.tag)
        clickable.linkInteractionListener?.onClick(clickable)
        assertEquals(listOf(url), opened)
    }

    @Test
    fun `a line built without a handler carries no listener`() {
        val text = buildLineAnnotatedString(line(plain("https://example.test")), cursorVisible = false)
        val clickable = text.getLinkAnnotations(0, text.length).single().item as LinkAnnotation.Clickable
        assertNull(clickable.linkInteractionListener)
    }

    // ------------------------------------------------------------- fixtures --

    private fun line(vararg runs: TerminalRun) = TerminalSnapshotLine(runs.toList(), isWrapped = false)

    private fun plain(text: String) = TerminalRun(text, TerminalStyle())

    private fun bold(text: String) = TerminalRun(text, TerminalStyle(bold = true))

    private fun green(text: String) = TerminalRun(text, TerminalStyle(foreground = TerminalColor.Indexed(2)))

    private fun rendered(line: TerminalSnapshotLine) = line.runs.joinToString("") { it.text }

    private fun spanAt(text: AnnotatedString, index: Int) =
        text.spanStyles.filter { index in it.start until it.end }.maxByOrNull { it.end - it.start }!!.item

    private fun assertLinkAnnotations(
        line: TerminalSnapshotLine,
        vararg expected: Pair<String, Pair<Int, Int>>,
    ) {
        val text = buildLineAnnotatedString(line, cursorVisible = false)
        assertEquals(
            expected.map { (url, range) -> "terminal-url:$url" to range },
            text.getLinkAnnotations(0, text.length).map {
                (it.item as LinkAnnotation.Clickable).tag to (it.start to it.end)
            },
        )
    }
}