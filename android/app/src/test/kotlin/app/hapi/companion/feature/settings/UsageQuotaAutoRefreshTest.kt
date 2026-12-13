package app.hapi.companion.feature.settings

import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.UsageQuotaStore
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.protocol.wire.UsageMachineQuotas
import app.hapi.protocol.wire.UsageQuotasResponse
import java.io.IOException
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The Web quota switch and manual refresh, through the real Screen and state with fake hub answers. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class UsageQuotaAutoRefreshTest {
    @get:Rule val compose = createComposeRule()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    @After
    fun close() = scope.cancel()

    @Test
    fun `save waits for confirmation and shows failed changes until the switch is retried`() {
        val firstSave = CompletableDeferred<HubSettings>()
        val secondSave = CompletableDeferred<HubSettings>()
        val changes = mutableListOf<UpdateHubSettingsRequest>()
        mount(
            loadHubSettings = { hubSettings(true) },
            updateHubSettings = { patch ->
                changes += patch
                (if (changes.size == 1) firstSave else secondSave).await()
            },
        )

        compose.onNodeWithText(TITLE).assertIsDisplayed()
        compose.onNodeWithText(DESCRIPTION).assertIsDisplayed()
        compose.onNodeWithText(OFF_HINT).assertDoesNotExist()
        switch().assertIsOn().assertIsEnabled().performClick()

        progress().assertIsDisplayed()
        switch().assertIsOn().assertIsNotEnabled()
        compose.onNodeWithText(OFF_HINT).assertDoesNotExist()
        compose.onNodeWithText("Refresh quotas").assertIsEnabled()
        compose.runOnIdle { firstSave.completeExceptionally(IOException("Hub could not save the setting")) }

        compose.onNodeWithText("Hub could not save the setting").assertIsDisplayed()
        progress().assertDoesNotExist()
        switch().assertIsOn().assertIsEnabled().performClick()
        compose.runOnIdle { secondSave.complete(hubSettings(false)) }

        switch().assertIsOff().assertIsEnabled()
        compose.onNodeWithText(DESCRIPTION).assertIsDisplayed()
        compose.onNodeWithText(OFF_HINT).assertIsDisplayed()
        compose.onNodeWithText("Hub could not save the setting").assertDoesNotExist()
        compose.runOnIdle { assertEquals(List(2) { UpdateHubSettingsRequest(agentQuotaAutoRefresh = false) }, changes) }
    }

    @Test
    fun `retry the setting read and manually recover quotas while automatic checks are off`() {
        val firstRead = CompletableDeferred<HubSettings>()
        val secondRead = CompletableDeferred<HubSettings>()
        val firstRefresh = CompletableDeferred<UsageQuotasResponse>()
        val secondRefresh = CompletableDeferred<UsageQuotasResponse>()
        var reads = 0
        val quotaCalls = mutableListOf<Boolean>()
        mount(
            loadHubSettings = { (if (++reads == 1) firstRead else secondRead).await() },
            loadQuotas = { refresh ->
                quotaCalls += refresh
                when {
                    !refresh -> snapshot("Old account")
                    quotaCalls.size == 2 -> firstRefresh.await()
                    else -> secondRefresh.await()
                }
            },
        )

        progress().assertIsDisplayed()
        switch().assertDoesNotExist()
        compose.onNodeWithText(OFF_HINT).assertDoesNotExist()
        compose.runOnIdle { firstRead.completeExceptionally(IOException("Hub setting could not be read")) }
        compose.onNodeWithText("Hub setting could not be read").assertIsDisplayed()
        switch().assertDoesNotExist()
        compose.onNodeWithText("Retry").assertIsEnabled().performClick()
        progress().assertIsDisplayed()
        compose.runOnIdle { secondRead.complete(hubSettings(false)) }

        switch().assertIsOff().assertIsEnabled()
        compose.onNodeWithText(OFF_HINT).assertIsDisplayed()
        compose.onNodeWithText("Retry").assertDoesNotExist()
        compose.onNodeWithText("Hub setting could not be read").assertDoesNotExist()
        compose.onNodeWithText("Refresh quotas").assertIsEnabled().performClick()

        compose.onNodeWithText("Refreshing…").assertIsDisplayed().assertIsNotEnabled()
        compose.onNodeWithText("Old account").assertIsDisplayed()
        compose.runOnIdle { firstRefresh.completeExceptionally(IOException("Quota refresh timed out")) }
        compose.onNodeWithText("Refresh failed. Showing previously loaded quotas.").assertIsDisplayed()
        compose.onNodeWithText("Old account").assertIsDisplayed()
        compose.onNodeWithText("Refresh quotas").assertIsEnabled().performClick()
        compose.runOnIdle { secondRefresh.complete(snapshot("New account")) }

        compose.onNodeWithText("New account").assertIsDisplayed()
        compose.onNodeWithText("Old account").assertDoesNotExist()
        compose.onNodeWithText("Quota unavailable").assertDoesNotExist()
        compose.onNodeWithText(OFF_HINT).assertIsDisplayed()
        compose.runOnIdle { assertEquals(listOf(false, true, true), quotaCalls) }
    }

    @Test
    fun `a hub that omits the field has no switch and keeps manual refresh`() {
        mount(loadHubSettings = { hubSettings(null) })

        compose.onNodeWithText(TITLE).assertDoesNotExist()
        switch().assertDoesNotExist()
        compose.onNodeWithText(OFF_HINT).assertDoesNotExist()
        compose.onNodeWithText("Refresh quotas").assertIsDisplayed().assertIsEnabled()
    }

    private fun mount(
        loadHubSettings: suspend () -> HubSettings,
        loadQuotas: suspend (Boolean) -> UsageQuotasResponse = { UsageQuotasResponse(emptyList()) },
        updateHubSettings: suspend (UpdateHubSettingsRequest) -> HubSettings = { error("Unexpected settings update") },
    ) {
        val quotaStore = UsageQuotaStore(
            scope = scope,
            loadQuotas = loadQuotas,
            loadHubSettings = loadHubSettings,
            updateHubSettings = updateHubSettings, nowMs = JvmClock.monotonicMs,
        )
        val viewModel = UsageViewModel(
            gateway = { _, _ -> SAMPLE_USAGE_SUMMARY },
            quotaStore = quotaStore,
            scope = scope,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                UsageScreen(viewModel, onBack = {})
            }
        }
        compose.waitForIdle()
    }

    private fun switch() = compose.onNode(hasText("Query agent quotas automatically") and isToggleable())

    private fun progress() = compose.onNode(
        SemanticsMatcher.expectValue(SemanticsProperties.ProgressBarRangeInfo, ProgressBarRangeInfo.Indeterminate),
        useUnmergedTree = true,
    )

    private fun hubSettings(enabled: Boolean?) = HubSettings(
        sessionSummaryContract = false,
        sessionSummaryInChat = false,
        agentQuotaAutoRefresh = enabled,
    )

    private fun snapshot(accountLabel: String) = UsageQuotasResponse(
        machines = listOf(
            UsageMachineQuotas(
                machineId = "machine-1",
                machineName = "Laptop",
                supported = true,
                accounts = listOf(
                    AgentQuotaAccount("codex", available = true, status = "ok", buckets = emptyList(), accountLabel = accountLabel),
                ),
            ),
        ),
    )

    private companion object {
        const val TITLE = "Automatic quota checks"
        const val DESCRIPTION = "On by default. When off, background polls show the last snapshot without starting CLIs; the refresh button still queries every machine. Turn this off if a signed-out CLI keeps opening a login page."
        const val OFF_HINT = "Automatic checks are off; the values below are from the last snapshot. Press “Refresh quotas” to query now."
    }
}
