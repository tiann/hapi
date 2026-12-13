package app.hapi.companion.feature.chat.voice

import android.media.AudioManager
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The call route handshake (P6d): what a voice session does to `AudioManager`
 * on the way in and on the way out, scripted instead of played. The device
 * side ([AndroidVoiceAudioSystem]) is exercised for real only on hardware — see
 * the P6d report's device items.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class VoiceAudioRouteTest {
    private class FakeAudioSystem(
        var audioMode: Int = AudioManager.MODE_NORMAL,
        var grantsFocus: Boolean = true,
        var hasSpeaker: Boolean = true,
    ) : VoiceAudioSystem {
        val calls = CopyOnWriteArrayList<String>()
        var onLoss: (() -> Unit)? = null
        var speakerInUse = false
        var focusHeld = false
        var previousSpeaker = false

        override fun requestVoiceFocus(onLoss: () -> Unit): Boolean {
            calls += "focus.request"
            if (!grantsFocus) return false
            focusHeld = true
            this.onLoss = onLoss
            return true
        }

        override fun abandonVoiceFocus() {
            calls += "focus.abandon"
            focusHeld = false
            onLoss = null
        }

        override fun currentMode(): Int = audioMode

        override fun setMode(mode: Int) {
            calls += "mode=$mode"
            audioMode = mode
        }

        override fun useBuiltinSpeaker(): Boolean {
            calls += "speaker.on"
            if (!hasSpeaker) return false
            previousSpeaker = speakerInUse
            speakerInUse = true
            return true
        }

        override fun clearBuiltinSpeaker() {
            calls += "speaker.off"
            speakerInUse = previousSpeaker
            previousSpeaker = false
        }

        fun loseFocus() {
            val listener = onLoss
            focusHeld = false
            onLoss = null
            listener?.invoke()
        }
    }

    @Test
    fun `a call claims focus, enters call mode and comes out of the loudspeaker`() {
        val system = FakeAudioSystem(audioMode = AudioManager.MODE_NORMAL)
        val route = VoiceAudioRoute(system) {}

        assertTrue(route.activate())
        assertTrue(route.isActive)
        assertEquals(
            listOf("focus.request", "mode=3", "speaker.on"),
            system.calls.take(3),
        )
        assertEquals(AudioManager.MODE_IN_COMMUNICATION, system.audioMode)
        assertTrue(system.speakerInUse)
        assertTrue(system.focusHeld)
    }

    @Test
    fun `leaving the call puts the previous route and focus back`() {
        val system = FakeAudioSystem(audioMode = AudioManager.MODE_NORMAL)
        val route = VoiceAudioRoute(system) {}

        route.activate()
        route.deactivate()

        assertFalse(route.isActive)
        assertFalse(system.speakerInUse, "the loudspeaker route is given back")
        assertEquals(AudioManager.MODE_NORMAL, system.audioMode, "the pre-call audio mode is back")
        assertFalse(system.focusHeld)
        assertEquals(listOf("speaker.off", "mode=0", "focus.abandon"), system.calls.takeLast(3))
    }

    @Test
    fun `a mode that was already a call is the mode restored`() {
        val system = FakeAudioSystem(audioMode = AudioManager.MODE_IN_CALL)
        val route = VoiceAudioRoute(system) {}

        route.activate()
        route.deactivate()

        assertEquals(AudioManager.MODE_IN_CALL, system.audioMode)
    }

    @Test
    fun `activating twice is one route, deactivating twice is one restore`() {
        val system = FakeAudioSystem()
        val route = VoiceAudioRoute(system) {}

        assertTrue(route.activate())
        assertTrue(route.activate())
        assertEquals(1, system.calls.count { it == "speaker.on" })
        assertEquals(1, system.calls.count { it == "focus.request" })

        route.deactivate()
        route.deactivate()
        assertEquals(1, system.calls.count { it == "speaker.off" })
        assertEquals(1, system.calls.count { it == "focus.abandon" })
    }

    @Test
    fun `deactivating a route that was never taken changes nothing`() {
        val system = FakeAudioSystem()
        VoiceAudioRoute(system) {}.deactivate()
        assertTrue(system.calls.isEmpty(), "calls=${system.calls}")
    }

    @Test
    fun `a refused focus never touches the audio mode`() {
        val system = FakeAudioSystem(grantsFocus = false)
        val route = VoiceAudioRoute(system) {}

        assertFalse(route.activate())
        assertFalse(route.isActive)
        assertFalse(system.calls.any { it.startsWith("mode=") }, "calls=${system.calls}")
        assertFalse(system.calls.contains("speaker.on"), "calls=${system.calls}")
    }

    @Test
    fun `a device without a loudspeaker unwinds the mode and the focus`() {
        val system = FakeAudioSystem(hasSpeaker = false)
        val route = VoiceAudioRoute(system) {}

        assertFalse(route.activate())
        assertFalse(route.isActive)
        assertEquals(AudioManager.MODE_NORMAL, system.audioMode, "the call mode is not left behind")
        assertFalse(system.focusHeld, "the focus is given back when the route cannot be taken")
    }

    @Test
    fun `a later activation works after a failed one`() {
        val system = FakeAudioSystem(grantsFocus = false)
        val route = VoiceAudioRoute(system) {}
        assertFalse(route.activate())

        system.grantsFocus = true
        assertTrue(route.activate())
        assertEquals(AudioManager.MODE_IN_COMMUNICATION, system.audioMode)
        route.deactivate()
        assertEquals(AudioManager.MODE_NORMAL, system.audioMode)
    }

    @Test
    fun `losing audio focus ends a live call, and only a live one`() {
        val system = FakeAudioSystem()
        val ends = AtomicInteger()
        val route = VoiceAudioRoute(system) { ends.incrementAndGet() }

        route.activate()
        system.loseFocus()
        assertEquals(1, ends.get())

        route.deactivate()
        system.loseFocus()
        assertEquals(1, ends.get(), "an ended call cannot be ended twice by the same focus")
    }
}
