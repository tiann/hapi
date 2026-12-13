package app.hapi.companion.feature.home

import android.content.Context
import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The skew banner's rows say under their greyed Restart why it waits (web
 * `RunnerVersionSkewBanner.tsx`'s `restartTitle`), and only the row that can
 * restart answers.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalCoroutinesApi::class)
class RunnerSkewReasonTest {
    @get:Rule val compose = createComposeRule()

    private fun machine(id: String, installedCliMtimeMs: Long, supervisedRestart: Boolean) = Machine(
        id = id,
        namespace = "ns",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(
            host = "$id.local",
            platform = "darwin",
            happyCliVersion = "0.30.7",
            displayName = id,
            capabilities = null, // pre-capabilities runner: fully skewed
            startedCliMtimeMs = 100,
            installedCliMtimeMs = installedCliMtimeMs,
            supervisedRestart = supervisedRestart,
        ),
        metadataVersion = 1,
        runnerStateVersion = 1,
    )

    @Test
    fun `each blocked row says the one reason its restart waits for`() = runTest {
        val restarted = mutableListOf<String>()
        val chrome = RunnerSkewChrome(
            machines = MutableStateFlow(
                listOf(
                    machine("stale", installedCliMtimeMs = 100, supervisedRestart = true),
                    machine("unsupervised", installedCliMtimeMs = 200, supervisedRestart = false),
                    machine("ready", installedCliMtimeMs = 200, supervisedRestart = true),
                ),
            ),
            restartRunner = { restarted += it },
            scope = backgroundScope,
            nowMs = { 0L },
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface { RunnerSkewBanner(chrome) }
            }
        }
        // The chrome's state is combined on the test scheduler: let it speak, then the banner.
        testScheduler.runCurrent()
        compose.waitForIdle()

        // Two blocked rows, each with its sentence under it; the third has none.
        compose.onAllNodesWithTag("runner-skew-restart-reason").assertCountEquals(2)
        compose.onNodeWithText(
            "Restart only helps after a newer HAPI CLI is installed on that host. It does not download packages.",
        ).assertIsDisplayed()
        compose.onNodeWithText(
            "Restart only works when the runner is supervised (HAPI_RUNNER_SUPERVISED=1 / systemd). Unsupervised stop would leave the host offline.",
        ).assertIsDisplayed()

        // Only the row that can restart offers the word "Restart"; the two others say it is unavailable.
        val restart = ApplicationProvider.getApplicationContext<Context>().getString(R.string.runner_skew_restart)
        val unavailable = ApplicationProvider.getApplicationContext<Context>().getString(R.string.runner_skew_restart_unavailable)
        compose.onAllNodesWithText(restart).assertCountEquals(1)
        compose.onAllNodesWithText(unavailable).assertCountEquals(2)
        compose.onAllNodesWithText(restart)[0].performScrollTo().assertIsEnabled().assertIsDisplayed().performClick()
        runCurrent()
        assertEquals(listOf("ready"), restarted)
    }
}
