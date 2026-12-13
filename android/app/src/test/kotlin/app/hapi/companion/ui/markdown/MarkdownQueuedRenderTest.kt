package app.hapi.companion.ui.markdown

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The bounded on-demand pipeline as the row sees it: [Markdown]'s producer
 * pulls documents through [MarkdownRenderCache.documentQueued], so two rows of
 * the same source share one parse, the live→settled flip upgrades the flight
 * instead of re-parsing it, a row that leaves before its parse starts costs
 * nothing, a source past the parse budget keeps its original words, and a
 * recoverable parse failure renders those words instead of crashing.
 *
 * Workers park on gates; every gate is bounded (5 s) and counted down in
 * `finally`, so a failing assertion releases its worker instead of leaking a
 * Default thread into the rest of the run.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class MarkdownQueuedRenderTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(cache: MarkdownRenderCache, content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                        Column { content() }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `two rows with the same source parse it once`() {
        val parses = AtomicInteger(0)
        val cache = MarkdownRenderCache(
            parseDocument = { parses.incrementAndGet(); prepareDocument(it) },
        )
        val source = buildString { repeat(12) { index -> append("Paragraph $index of the shared source.\n\n") } }
        mount(cache) {
            Markdown(source)
            Markdown(source)
        }
        compose.waitUntil(5_000) { cache.stats().parses == 1L && cache.stats().entries == 1 }
        assertEquals(1, cache.stats().parses, "the second row must join the first row's flight")
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `a source past the parse budget keeps its original words`() {
        val source = buildString { repeat(60) { append("**bold** plain\n") } }
        val cache = MarkdownRenderCache(maxParseChars = source.length - 1)
        mount(cache) { Markdown(source) }
        // No parse was spent and nothing was truncated: the fallback is the
        // operator's original text, asterisks and all — the rich path would
        // have rendered "bold" without them.
        compose.onNodeWithText("**bold**", substring = true).assertExists()
        assertEquals(0, cache.stats().parses)
        assertNull(cache.cached(source))
    }

    @Test
    fun `a recoverable parse failure renders the row's own words instead of crashing`() {
        val source = "**bold** plain paragraph"
        val cache = MarkdownRenderCache(
            parseDispatcher = Dispatchers.Default,
            parseDocument = { throw IllegalStateException("the parser choked") },
        )
        mount(cache) { Markdown(source) }
        // Wait for the failure to settle before claiming what it left behind.
        compose.waitUntil(5_000) { cache.stats().pending == 0 }
        // The composition never went down, and the row keeps its own words —
        // the literal `**bold**`, which the rich path would have stripped.
        compose.onNodeWithText(source, substring = true).assertExists()
        assertEquals(0, cache.stats().parses)
        assertNull(cache.cached(source))
        assertEquals(0, cache.stats().pending)
    }

    @Test
    fun `settling a live tail upgrades its flight instead of reparsing it`() {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val parses = AtomicInteger(0)
        val cache = MarkdownRenderCache(
            parseDispatcher = Dispatchers.Default,
            parseDocument = {
                parses.incrementAndGet()
                parseStarted.countDown()
                checkGate(gate)
                prepareDocument(it)
            },
        )
        var streaming by mutableStateOf(true)
        try {
            compose.setContent {
                HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                    Surface {
                        CompositionLocalProvider(
                            LocalMarkdownRenderCache provides cache,
                            LocalMarkdownStreaming provides MarkdownStreaming(isStreaming = streaming),
                        ) {
                            Markdown("# The tail the agent is still writing")
                        }
                    }
                }
            }
            compose.waitForIdle()
            assertTrue(parseStarted.await(5, TimeUnit.SECONDS))
            assertEquals(1, parses.get())
            // The turn ends while the live revision is still parsing: the
            // settled request must join that flight, not start a second parse
            // of the same text, and its result is published exactly once.
            streaming = false
            compose.waitForIdle()
            gate.countDown()
            compose.waitUntil(5_000) { cache.cached("# The tail the agent is still writing") != null }
            assertEquals(1, parses.get())
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    @Test
    fun `a drawn live paragraph becomes settled without another parse or eviction`() {
        val source = "**Ready** with a [link](https://example.test)."
        val prepared = CopyOnWriteArrayList<ParsedMarkdown>()
        val cache = MarkdownRenderCache(parseDocument = { prepareDocument(it).also(prepared::add) })
        var streaming by mutableStateOf(true)
        mount(cache) {
            CompositionLocalProvider(LocalMarkdownStreaming provides MarkdownStreaming(isStreaming = streaming)) {
                Markdown(source)
            }
        }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("Ready with a link.").fetchSemanticsNodes().isNotEmpty()
        }
        assertEquals(0, cache.stats().entries)
        assertEquals(1, prepared.size)
        streaming = false
        compose.waitForIdle()
        compose.waitUntil(5_000) { cache.cached(source) != null }
        assertSame(prepared.single(), cache.cached(source))
        assertEquals(1, cache.stats().parses)
        assertEquals(0, cache.stats().evictions)
        compose.onNodeWithText("Ready with a link.").assertExists()
    }

    @Test
    fun `same component never promotes stale content or a previous cache across a turn boundary`() {
        val parsed = CopyOnWriteArrayList<String>()
        val first = MarkdownRenderCache(parseDocument = { parsed.add(it); prepareDocument(it) })
        val next = MarkdownRenderCache(parseDocument = { parsed.add(it); prepareDocument(it) })
        var cache by mutableStateOf(first)
        var text by mutableStateOf("**First** draft")
        var streaming by mutableStateOf(true)
        mount(first) {
            CompositionLocalProvider(
                LocalMarkdownStreaming provides MarkdownStreaming(isStreaming = streaming),
                LocalMarkdownRenderCache provides cache,
            ) { Markdown(text) }
        }
        compose.waitUntil(5_000) { compose.onAllNodesWithText("First draft").fetchSemanticsNodes().isNotEmpty() }
        text = "**Final** version"
        streaming = false
        compose.waitForIdle()
        compose.waitUntil(5_000) { first.cached("**Final** version") != null }
        assertNull(first.cached("**First** draft"))
        cache = next
        compose.waitForIdle()
        compose.waitUntil(5_000) { next.cached("**Final** version") != null }
        assertEquals(listOf("**First** draft", "**Final** version", "**Final** version"), parsed.toList())
        compose.onNodeWithText("Final version").assertExists()
    }

    @Test
    fun `a row that leaves before its parse starts costs no parse`() {
        val parseStarted = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val parsed = CopyOnWriteArrayList<String>()
        val cache = MarkdownRenderCache(
            parseConcurrency = 1,
            parseDispatcher = Dispatchers.Default,
            parseDocument = { source ->
                parseStarted.countDown()
                checkGate(gate)
                parsed.add(source)
                prepareDocument(source)
            },
        )
        var showSecond by mutableStateOf(false)
        try {
            compose.setContent {
                HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                    Surface {
                        CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                            Column {
                                Markdown("alpha source")
                                if (showSecond) Markdown("beta source")
                            }
                        }
                    }
                }
            }
            compose.waitForIdle()
            // alpha holds the only worker; beta can only queue behind it.
            assertTrue(parseStarted.await(5, TimeUnit.SECONDS))
            showSecond = true
            compose.waitForIdle()
            showSecond = false
            compose.waitForIdle()
            gate.countDown()
            compose.waitUntil(5_000) { cache.cached("alpha source") != null }
            assertEquals(listOf("alpha source"), parsed, "beta's flight was dropped un-started")
            assertEquals(1, cache.stats().parses)
            assertEquals(0, cache.stats().pending)
        } finally {
            gate.countDown()
        }
    }

    /** Bounded gate wait: a failing test releases this worker within 5 seconds. */
    private fun checkGate(gate: CountDownLatch) {
        check(gate.await(5, TimeUnit.SECONDS)) { "the test never opened the gate" }
    }
}
