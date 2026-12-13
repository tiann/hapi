package app.hapi.companion.feature.home

import android.content.Context
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.DisconnectReason
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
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
 * P6b — the connection banners as assistive tech meets them.
 *
 * A banner appears without being asked for, so it is a live region: TalkBack
 * says it (polite) or interrupts for it (assertive, when what happened is an
 * error). The web twins carry the same split — `role="status"` on the offline,
 * syncing and updating strips, `role="alert"` on a reconnect that has a
 * failure behind it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalCoroutinesApi::class)
class ConnectionBannersA11yTest {
    @get:Rule val compose = createComposeRule()

    private val app = ApplicationProvider.getApplicationContext<Context>()

    private fun liveRegion(mode: LiveRegionMode) =
        SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, mode)

    private fun mount(content: @Composable () -> Unit) {
        compose.setContent { HapiTheme(darkTheme = false, dynamicColor = false) { Surface { content() } } }
        compose.waitForIdle()
    }

    // ------------------------------------------------- the connection strips --

    @Test
    fun `the offline strip is a polite live region that says its message`() {
        mount { OfflineBanner() }

        val strip = compose.onNodeWithTag("offline-banner")
            .assert(liveRegion(LiveRegionMode.Polite))
            .assertIsDisplayed()
        // One node: the sentence is what is read, not a spinner and a fragment.
        compose.onNodeWithText(app.getString(R.string.connection_offline)).assertExists()
        strip.assertExists()
    }

    @Test
    fun `a reconnect without a reason is polite`() {
        mount { ReconnectingBanner(GlobalConnectionNotice.Reconnecting(null)) }

        compose.onNodeWithTag("reconnecting-banner")
            .assert(liveRegion(LiveRegionMode.Polite))
            .assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.connection_reconnecting)).assertExists()
    }

    @Test
    fun `a reconnect behind a failure interrupts`() {
        val failure = ConnectionFailure(DisconnectReason.TransportError, 502)
        mount { ReconnectingBanner(GlobalConnectionNotice.Reconnecting(failure)) }

        // The reason is read with the sentence, in that one node: the sentence,
        // then why in parentheses.
        compose.onNodeWithTag("reconnecting-banner")
            .assert(liveRegion(LiveRegionMode.Assertive))
            .assertIsDisplayed()
            .assertTextContains(app.getString(R.string.connection_reconnecting), substring = true)
            .assertTextContains("HTTP 502", substring = true)
    }

    @Test
    fun `the syncing strip is a polite live region`() {
        mount { SyncingBanner() }

        compose.onNodeWithTag("syncing-banner")
            .assert(liveRegion(LiveRegionMode.Polite))
            .assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.connection_syncing)).assertExists()
    }

    @Test
    fun `the sign-in refresh strip interrupts and names the status that failed`() {
        // P6o: the sign-in had to be refreshed and the refresh failed. It is an
        // error with a reason, so it interrupts (the web gives a banner with a
        // reason `role="alert"`) and the 401 rides along in parentheses.
        val failure = ConnectionFailure(DisconnectReason.AuthRefreshFailure, 401)
        mount { AuthRefreshBanner(GlobalConnectionNotice.AuthRefresh(failure)) }

        compose.onNodeWithTag("auth-refresh-banner")
            .assert(liveRegion(LiveRegionMode.Assertive))
            .assertIsDisplayed()
            .assertTextContains(app.getString(R.string.connection_auth_refresh_failed), substring = true)
            .assertTextContains("HTTP 401", substring = true)
    }

    // ------------------------------------------------------ the skew banner --

    private fun skewedMachine(id: String, installedCliMtimeMs: Long, supervisedRestart: Boolean) = Machine(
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
            capabilities = null, // a runner that predates capabilities: skewed
            startedCliMtimeMs = 100,
            installedCliMtimeMs = installedCliMtimeMs,
            supervisedRestart = supervisedRestart,
        ),
        metadataVersion = 1,
        runnerStateVersion = 1,
    )

    private fun chrome(restart: suspend (String) -> Unit) = RunnerSkewChrome(
        machines = MutableStateFlow(listOf(skewedMachine("stale", installedCliMtimeMs = 200, supervisedRestart = true))),
        restartRunner = restart,
        scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined),
        nowMs = { 0L },
    )

    @Test
    fun `the skew banner announces its summary, and a restart that failed interrupts`() = runTest {
        val chrome = chrome { error("hub said no") }
        mount { RunnerSkewBanner(chrome) }
        testScheduler.runCurrent()
        compose.waitForIdle()

        // The count line is the skew banner's one polite announcement: the rows
        // and their buttons are read by walking, not shouted.
        compose.onAllNodes(liveRegion(LiveRegionMode.Polite)).assertCountEquals(1)
        compose.onNodeWithTag("runner-skew-banner").assertIsDisplayed()

        // A restart that comes back an error is an error: assertive.
        compose.onNodeWithText(app.getString(R.string.runner_skew_restart)).performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("runner-skew-restart-error").assert(liveRegion(LiveRegionMode.Assertive))
    }

    @Test
    fun `the minimized skew chip is a polite live region too`() {
        val chrome = chrome { }
        mount { RunnerSkewBanner(chrome) }
        compose.waitForIdle()
        chrome.minimize()
        compose.waitForIdle()

        compose.onNodeWithTag("runner-skew-minimized")
            .assert(liveRegion(LiveRegionMode.Polite))
            .assertIsDisplayed()
    }
}
