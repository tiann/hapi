package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import app.hapi.companion.feature.sessions.SessionActionFailure
import app.hapi.companion.feature.sessions.SessionActionFailureDialog
import app.hapi.companion.ui.theme.HapiTheme
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The failure dialog of a session action (web `SessionActionErrorDialog`): an
 * archive the hub refused, and a reopen whose request never got through, each
 * over the session list of the row-state seed.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class SessionActionFailureDialogSpecimenTest {
    @get:Rule val compose = createComposeRule()
    @Test fun archiveLight() = show("failure-dialog-archive", SpecimenTheme.Light, SessionActionFailure.Archive("s1", "归档清理失败：代理进程没有退出"))
    @Test fun archiveDark() = show("failure-dialog-archive", SpecimenTheme.Dark, SessionActionFailure.Archive("s1", "归档清理失败：代理进程没有退出"))
    @Test fun reopenLight() = show("failure-dialog-reopen", SpecimenTheme.Light, SessionActionFailure.Reopen("s2", null, neverAnswered = true))
    @Test fun reopenDark() = show("failure-dialog-reopen", SpecimenTheme.Dark, SessionActionFailure.Reopen("s2", null, neverAnswered = true))

    private fun show(name: String, theme: SpecimenTheme, failure: SessionActionFailure) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                }
                SessionActionFailureDialog(failure, onClose = {})
            }
        }
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }
}
