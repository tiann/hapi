package app.hapi.companion.feature.chat

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * ChatScreen's voice-call lifecycle wiring (P6d): leaving the foreground ends
 * the call and hands the microphone back, and coming back to the foreground
 * never reopens it. The observer under test is the one ChatScreen installs, so
 * this is the wiring itself rather than a stand-in for it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34])
class VoiceSessionLifecycleTest {
    @get:Rule
    val composeRule = createComposeRule()

    private class TestOwner : LifecycleOwner {
        val registry = LifecycleRegistry(this)
        override val lifecycle: Lifecycle get() = registry
    }

    @Test
    fun `going to the background stops a live voice session`() {
        val owner = TestOwner()
        val stops = AtomicInteger()
        owner.registry.addObserver(voiceSessionStopObserver(enabled = true) { stops.incrementAndGet() })
        owner.registry.currentState = Lifecycle.State.RESUMED

        // Home button / lock screen: the screen stops, the session ends with it.
        owner.registry.currentState = Lifecycle.State.CREATED
        assertEquals(1, stops.get())

        // Returning does not start anything: no restart happens on the way back in.
        owner.registry.currentState = Lifecycle.State.RESUMED
        assertEquals(1, stops.get())

        // And the next backgrounding stops again, if the user restarted the call by hand.
        owner.registry.currentState = Lifecycle.State.CREATED
        assertEquals(2, stops.get())
    }

    @Test
    fun `a session that is not live is untroubled by the background`() {
        val owner = TestOwner()
        val stops = AtomicInteger()
        owner.registry.addObserver(voiceSessionStopObserver(enabled = false) { stops.incrementAndGet() })
        owner.registry.currentState = Lifecycle.State.RESUMED
        owner.registry.currentState = Lifecycle.State.CREATED
        assertEquals(0, stops.get())
    }

    @Test
    fun `pausing alone is not leaving the foreground`() {
        val owner = TestOwner()
        val stops = AtomicInteger()
        owner.registry.addObserver(voiceSessionStopObserver(enabled = true) { stops.incrementAndGet() })
        owner.registry.currentState = Lifecycle.State.RESUMED

        // STARTED is what a dialog over the screen looks like; only ON_STOP ends the call.
        owner.registry.currentState = Lifecycle.State.STARTED
        assertEquals(0, stops.get())
    }

    @Test
    fun `an observer removed on dispose stops listening`() {
        val owner = TestOwner()
        val stops = AtomicInteger()
        val observer = voiceSessionStopObserver(enabled = true) { stops.incrementAndGet() }
        owner.registry.addObserver(observer)
        owner.registry.currentState = Lifecycle.State.RESUMED
        owner.registry.removeObserver(observer)

        owner.registry.currentState = Lifecycle.State.CREATED
        assertEquals(0, stops.get())
    }

    @Test
    fun `the composable ChatScreen installs really observes the screen lifecycle`() {
        val owner = TestOwner()
        val stops = AtomicInteger()
        owner.registry.currentState = Lifecycle.State.RESUMED
        composeRule.setContent {
            CompositionLocalProvider(LocalLifecycleOwner provides owner) {
                VoiceSessionStopOnBackground(enabled = true, onStop = { stops.incrementAndGet() })
            }
        }
        composeRule.waitForIdle()
        assertEquals(0, stops.get())

        // Home / lock screen.
        composeRule.runOnIdle { owner.registry.currentState = Lifecycle.State.CREATED }
        composeRule.waitForIdle()
        assertEquals(1, stops.get())

        // Restarted by hand and backgrounded again: the composable is still listening.
        composeRule.runOnIdle { owner.registry.currentState = Lifecycle.State.RESUMED }
        composeRule.runOnIdle { owner.registry.currentState = Lifecycle.State.CREATED }
        composeRule.waitForIdle()
        assertEquals(2, stops.get())
    }
}
