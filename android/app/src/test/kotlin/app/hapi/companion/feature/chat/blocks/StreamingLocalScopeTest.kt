package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createComposeRule
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c, scroll smoothness: who is told when the agent's live tail moves.
 *
 * The transcript provides [LocalStreamingBlocks] over the whole thread: every row
 * is under the provider, but only the streaming part reads it. A *static*
 * composition local keeps no reader list, so providing a new value invalidates
 * the entire subtree under the provider — with this value moving on every token
 * of a running turn, that recomposed every row of the conversation, the reader's
 * long scrolled history included. Read dynamically, only the blocks that ask are
 * invalidated, and only when the set they ask about actually differs.
 *
 * The `settled` probe stands for a row the reader has scrolled past: under the
 * provider, not a reader. `tail` stands for the part being written.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class StreamingLocalScopeTest {

    @get:Rule val compose = createComposeRule()

    /** Compositions per probe name. */
    private val compositions = HashMap<String, Int>()

    @Composable
    private fun Probe(name: String, readsStreaming: Boolean) {
        compositions[name] = (compositions[name] ?: 0) + 1
        if (readsStreaming) {
            // A row that is the live tail asks who is streaming.
            @Suppress("UNUSED_EXPRESSION")
            LocalStreamingBlocks.current
        }
    }

    private fun count(name: String) = compositions[name] ?: 0

    /** Reads the value in a scope of its own, so the test measures the local, not lambda memoization. */
    @Composable
    private fun StreamingProvider(holder: MutableState<Set<String>>, content: @Composable () -> Unit) {
        CompositionLocalProvider(LocalStreamingBlocks provides holder.value) { content() }
    }

    private fun mount(holder: MutableState<Set<String>>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    StreamingProvider(holder) {
                        Column {
                            Probe(name = "settled", readsStreaming = false)
                            Probe(name = "tail", readsStreaming = true)
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a value that did not change recomposes nothing`() {
        val holder = mutableStateOf(setOf("a1"))
        mount(holder)
        assertEquals(1, count("settled"))
        assertEquals(1, count("tail"))

        // A new instance of the same set: the transcript hands one over whenever
        // the block list changes, which is once per token.
        holder.value = LinkedHashSet(setOf("a1"))
        compose.waitForIdle()
        assertEquals(1, count("settled"), "an equal value must not invalidate anything")
        assertEquals(1, count("tail"), "an equal value must not invalidate anything")
    }

    @Test
    fun `a moving tail recomposes the tail alone`() {
        val holder = mutableStateOf(setOf("a1"))
        mount(holder)
        assertEquals(1, count("settled"))

        holder.value = setOf("a2")
        compose.waitForIdle()
        assertEquals(1, count("settled"), "a settled row read nothing, so nothing can tell it")
        assertEquals(2, count("tail"), "the live tail must be told")
    }
}
