package app.hapi.companion.ui.markdown

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import app.hapi.companion.ui.theme.HapiTheme
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6z D: inline math draws a KaTeX picture inside the run.
 *
 * `$…$`, `\(…\)` and mid-paragraph `$$…$$` take a placeholder the text reserves
 * (so the line has the room before the picture exists — a streamed formula does
 * not move the words after it, and a capture never re-widens a mounted run) and
 * the captured picture is drawn into that box. A renderer that produces no ink
 * leaves the formula's TeX in the run, in the code-span style, exactly as it
 * was before P6z.
 *
 * The renderer is injected ([LocalInlineMathRenderer]) so a JVM run never needs a
 * WebView; the real one is the offline KaTeX capture the shared card uses
 * ([KaTeXInlineMathRenderer] over `ShareCardMathCapture`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class InlineMathP6zTest {

    @get:Rule val compose = createComposeRule()

    private val requests = CopyOnWriteArrayList<InlineMathRequest>()

    @BeforeTest fun setUp() {
        InlineMathBitmaps.clear()
        InlineMathMetrics.clear()
        requests.clear()
    }

    @AfterTest fun tearDown() {
        InlineMathBitmaps.clear()
        InlineMathMetrics.clear()
    }

    // ------------------------------------------------------- the capture box --

    @Test
    fun `a formula reserves a box that grows with what it draws`() {
        val simple = reserveInlineMathBox("x^2")
        val tall = reserveInlineMathBox("\\frac{a}{b}")
        val wide = reserveInlineMathBox("x^2 + y^2 + z^2 + w^2 + v^2")

        // Always room for the line, above the baseline and a little below it.
        assertTrue(simple.widthEm > 0f)
        assertTrue(simple.ascentEm >= 0.9f)
        assertTrue(simple.descentEm >= 0.3f)
        // A fraction needs more room above *and* below than a bare power.
        assertTrue(tall.ascentEm > simple.ascentEm, "${tall.ascentEm} > ${simple.ascentEm}")
        assertTrue(tall.descentEm > simple.descentEm)
        // More glyphs, more width — the reservation follows the source.
        assertTrue(wide.widthEm > simple.widthEm)
        // And the estimate is a pure function: the same TeX reserves the same box.
        assertEquals(simple, reserveInlineMathBox("x^2"))
    }

    @Test
    fun `a captured formula teaches the next one its exact box`() {
        assertNull(InlineMathMetrics.exact("e^{i\\pi}+1=0"))

        InlineMathMetrics.record(latex = "e^{i\\pi}+1=0", widthPx = 240, heightPx = 60, fontPx = 30)
        val exact = assertNotNull(InlineMathMetrics.exact("e^{i\\pi}+1=0"))

        assertEquals(8f, exact.widthEm, 0.001f)
        assertEquals(2f, exact.heightEm, 0.001f)
        // The baseline split is inside the box, never outside it.
        assertTrue(exact.ascentEm + exact.descentEm <= exact.heightEm + 1e-4f)
    }

    // ------------------------------------------------------------ the render --

    @Test
    fun `an inline formula is a placeholder the picture fills`() {
        mount("Euler says \$x^2\$ exactly.", bitmap = ImageBitmap(30, 12))

        compose.waitForIdle()
        val text = texts().first { "x^2" in it.text }
        // The TeX is the run's own text (a copy of the message reads the formula
        // as its source), and the renderer was asked for the formula once.
        assertEquals(listOf("x^2"), requests.map { it.latex })
        assertFalse(text.text.contains("\$"), "the dollar delimiters are not drawn: " + text.text)
        // The picture landed: its measured box is now the formula's exact box.
        val exact = assertNotNull(InlineMathMetrics.exact("x^2"), "the capture recorded the formula's ink")
        // 30 x 12 at the body's pixel size (2x on this density bucket), in em.
        val fontPx = requests.first().fontPx
        assertEquals(30f / fontPx, exact.widthEm, 0.001f)
        assertNotNull(InlineMathBitmaps.get(requests.first().key))
    }

    @Test
    fun `the box is reserved before the picture lands, so the fill never moves the line`() {
        // A capture that has not answered yet: the run must already have the
        // formula's room, and filling it must not reflow the words around it —
        // that is what keeps a streamed formula from jumping.
        val pending = CompletableDeferred<ImageBitmap?>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxWidth()) {
                    CompositionLocalProvider(
                        LocalInlineMathRenderer provides InlineMathRenderer { request ->
                            requests += request
                            pending.await()
                        },
                    ) {
                        Markdown(text = "width \$x^2\$ after", modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
        compose.waitForIdle()
        val reserved = textBounds()

        pending.complete(ImageBitmap(30, 12))
        compose.waitForIdle()

        assertEquals(reserved, textBounds(), "the reserved box is the one the picture fills")
        assertNotNull(InlineMathMetrics.exact("x^2"), "the picture did land")
    }

    @Test
    fun `a second sight of the same formula does not ask the renderer again`() {
        mount("first \$x^2\$ and again \$x^2\$", bitmap = ImageBitmap(30, 12))
        compose.waitForIdle()
        // One request for the two occurrences (`InlineMathRequest.key` dedupes them).
        assertEquals(1, requests.size)

        val first = InlineMathBitmaps.get(requests.first().key)
        assertNotNull(first)
    }

    @Test
    fun `a formula whose picture never comes prints its TeX instead`() {
        mount("Euler says \$x^2\$ exactly.", bitmap = null)

        compose.waitForIdle()
        assertEquals(listOf("x^2"), requests.map { it.latex }, "the renderer was asked, and answered nothing")
        val text = texts().first { "x^2" in it.text }
        // The fallback is the raw TeX in the code-span style (the web's
        // `katex-error` look), not a hole where a picture should be.
        val at = text.text.indexOf("x^2")
        assertTrue(
            text.spanStyles.any {
                it.item.fontFamily == FontFamily.Monospace && it.start <= at && it.end >= at + 3
            },
            "the fallback keeps the monospace TeX span",
        )
        assertNull(InlineMathMetrics.exact("x^2"), "no ink, no measured box")
    }

    @Test
    fun `dollar, bracket and mid-paragraph display math all draw the same way`() {
        mount(
            "a \$x\$ b \\(y\\) c \$\$z\$\$ d",
            bitmap = ImageBitmap(20, 10),
        )
        compose.waitForIdle()
        assertEquals(listOf("x", "y", "z"), requests.map { it.latex }.distinct())
    }

    @Test
    fun `currency amounts are prose, not formulas`() {
        mount("The plan is \$200/mo and the bill is \$80 — total \$400 saved.", bitmap = ImageBitmap(20, 10))
        compose.waitForIdle()
        assertEquals(emptyList(), requests.map { it.latex })
        assertTrue(texts().any { it.text.contains("\$200/mo") })
    }

    // ------------------------------------------------------------- fixtures --

    private fun mount(text: String, bitmap: ImageBitmap?) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxWidth()) {
                    CompositionLocalProvider(
                        LocalInlineMathRenderer provides InlineMathRenderer { request ->
                            requests += request
                            bitmap
                        },
                    ) {
                        Markdown(text = text, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }

    /** The bounds of the text that carries the formula, in root coordinates. */
    private fun textBounds(): Rect {
        val found = mutableListOf<SemanticsNode>()
        fun walk(node: SemanticsNode) {
            if (node.config.getOrNull(SemanticsProperties.Text)?.any { "after" in it.text } == true) found += node
            node.children.forEach(::walk)
        }
        walk(compose.onRoot().fetchSemanticsNode())
        return found.first().boundsInRoot
    }

    /** Every text the walker drew, in tree order. */
    private fun texts(): List<AnnotatedString> {
        val out = mutableListOf<AnnotatedString>()
        fun walk(node: SemanticsNode) {
            node.config.getOrNull(SemanticsProperties.Text)?.let { out += it }
            node.children.forEach(::walk)
        }
        walk(compose.onRoot().fetchSemanticsNode())
        return out
    }
}