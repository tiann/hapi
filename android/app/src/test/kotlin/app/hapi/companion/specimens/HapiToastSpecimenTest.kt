package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.HapiToastHost
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.HapiToastTimer
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The web's toasts over the top of a conversation (`ToastContainer.tsx`,
 * `components/ui/Toast.tsx`), against references `toast-<what>` shot on a
 * phone 412 wide with `webref/toast-shoot.cjs`: one toast, two stacked, and
 * one that says why under its title. A plain page under it; the words are the
 * web's, in English as on the references. What is asserted of them is in
 * `HapiToastTest`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class HapiToastSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val one = "Cancelled"
    private val failed = "Could not cancel — the message is still there"

    @Test fun oneLight() = capture("toast-one", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = one))
    }
    @Test fun oneDark() = capture("toast-one", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = one))
    }
    @Test fun twoLight() = capture("toast-two", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = one))
        state.show(HapiToastWords(title = one))
    }
    @Test fun twoDark() = capture("toast-two", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = one))
        state.show(HapiToastWords(title = one))
    }
    @Test fun failedLight() = capture("toast-failed", SpecimenTheme.Light) { state ->
        state.show(HapiToastWords(title = failed, body = "Failed to fetch"))
    }
    @Test fun failedDark() = capture("toast-failed", SpecimenTheme.Dark) { state ->
        state.show(HapiToastWords(title = failed, body = "Failed to fetch"))
    }

    private fun capture(name: String, theme: SpecimenTheme, show: (HapiToastHostState) -> Unit) {
        // A clock that never runs: the toasts stay up for as long as the shot takes.
        val state = HapiToastHostState(HapiToastTimer { _, _ -> {} })
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) { Page(state) }
            }
        }
        compose.waitForIdle()
        show(state)
        compose.waitForIdle()
        compose.captureSpecimen(name, theme)
    }

    /** The toasts where the chat screen puts them: over everything, under the status bar's inset and 16, centred. */
    @Composable
    private fun Page(state: HapiToastHostState) {
        Box(Modifier.fillMaxSize()) {
            // The conversation under them: its header's 64, then the last thing said.
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxWidth().height(64.dp))
                Text(
                    "The hub is the always-on relay: it stores sessions and messages, fans out SSE events to clients, " +
                        "and forwards permission decisions back to the CLI.",
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
                )
            }
            HapiToastHost(state, Modifier.align(Alignment.TopCenter))
        }
    }
}
