package app.hapi.companion.ui.markdown

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c, scroll smoothness — what one row costs when it comes back on screen.
 *
 * Scrolling a long conversation composes rows the reader has already read and
 * decomposes the ones behind them. Two things used to happen on every return:
 * the block was handed to the background dispatcher to parse a document the
 * cache already held (a coroutine hop per row, per return), and every block —
 * prose included — walked its whole syntax tree looking for images to page
 * through. Both are gone; these tests are the measurement.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class MarkdownRowCostTest {

    @get:Rule val compose = createComposeRule()

    private val prose = buildString {
        repeat(30) { index -> append("Paragraph $index of a long answer, with `code` in it.\n\n") }
    }

    private fun mount(cache: MarkdownRenderCache, block: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                        Column { block() }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a row that returns to the composition is a cache hit, not another parse`() {
        val cache = MarkdownRenderCache()
        var mounted by mutableStateOf(true)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                        // A row entering and leaving a LazyColumn's window.
                        if (mounted) Markdown(prose) else Box {}
                    }
                }
            }
        }
        // The parse runs off the main thread; wait for it rather than for the
        // composition, which settles first.
        compose.waitUntil(5_000) { cache.cached(prose) != null }
        val afterFirstPaint = cache.stats()
        assertEquals(1, afterFirstPaint.parses, "the first paint parses the block once")

        // Out of the window, and back in — twice.
        repeat(2) {
            mounted = false
            compose.waitForIdle()
            mounted = true
            compose.waitForIdle()
        }

        val afterReturns = cache.stats()
        assertEquals(1, afterReturns.parses, "a returning row must not be parsed again")
        assertEquals(1, afterReturns.entries)
        assertTrue(afterReturns.hits >= 4, "every return is a hit: ${afterReturns.hits}")
    }

    @Test
    fun `prose never queries gallery entries`() {
        // Pre-parsed, so the claim is about the document and not about a parse that
        // has not landed yet: a document with no image node is never walked.
        val cache = MarkdownRenderCache()
        cache.prepare(setOf(prose))
        MarkdownGalleryQueries.reset()
        mount(cache) { Markdown(prose) }
        assertEquals(0, MarkdownGalleryQueries.total(), "30 paragraphs of prose carried no image")
    }

    @Test
    fun `a closed picture gallery never queries entries`() {
        val text = "![a picture](https://example.com/a.png)\n\nand its caption"
        val cache = MarkdownRenderCache()
        cache.prepare(setOf(text))
        MarkdownGalleryQueries.reset()
        mount(cache) { Markdown(text) }
        assertEquals(0, MarkdownGalleryQueries.total())
    }
}
