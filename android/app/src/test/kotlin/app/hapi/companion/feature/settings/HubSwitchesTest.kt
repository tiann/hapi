package app.hapi.companion.feature.settings

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.GithubPrAwarenessFeature
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.InputTranslationFeature
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The hub's switches on the General page as the web has them (`routes/settings/general.tsx`): the GitHub PR awareness
 * (from the hub's features), the input-translation default, the "bots still may" sub-switch under the disabled peer
 * tools, and the developer mode's telemetry — what each shows, when it can be changed, and what a change asks of the hub.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class HubSwitchesTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context: Context = ApplicationProvider.getApplicationContext()

    private val saved = mutableListOf<UpdateHubSettingsRequest>()
    private val awarenessSets = mutableListOf<Boolean>()

    private fun said(res: Int) = context.getString(res)

    private fun settings(
        disablePeerTools: Boolean? = false,
        botsOnly: Boolean? = null,
        translate: Boolean? = null,
        level: Int? = 0,
        source: String? = "default",
    ) = HubSettings(
        sessionSummaryContract = false, sessionSummaryInChat = false, autoTitlePerTurn = false,
        disablePeerTools = disablePeerTools, peerToolsBotsOnly = botsOnly, translateInputByDefault = translate, telemetryLevel = level, telemetryLevelSource = source,
    )

    private fun awareness(on: Boolean, source: String = "default") = FeaturesResponse(githubPrAwareness = GithubPrAwarenessFeature(on, source))

    private fun mount(
        isOwner: Boolean = true,
        hubSettings: HubSettings? = settings(),
        features: FeaturesResponse? = awareness(false),
        featuresState: HubFeaturesState? = null,
        awarenessError: String? = null,
        pending: Boolean = false,
    ) {
        compose.setContent {
            HapiTheme {
                Surface {
                    SettingsGeneralContent(
                        theme = ThemeSettings(mode = ThemeMode.LIGHT, dynamicColor = false),
                        language = AppLanguage.ENGLISH,
                        hubUrl = "https://hub.example",
                        hubInfo = HubInfoState.Loaded(HubHealthResponse(status = "ok", protocolVersion = 1)),
                        isOwner = isOwner,
                        hubSettings = hubSettings?.let { HubSettingsState.Loaded(it) },
                        hubSettingsSaveError = null,
                        onUpdateHubSettings = { saved += it },
                        hubFeatures = featuresState ?: features?.let { HubFeaturesState.Loaded(it) },
                        githubPrAwarenessPending = pending,
                        githubPrAwarenessError = awarenessError,
                        onSetGithubPrAwareness = { awarenessSets += it },
                        onOpenMachines = {},
                        onSetThemeMode = {},
                        onSetDynamicColor = {},
                        onSetPreset = {},
                        onSetLanguage = {},
                        onRetryHubInfo = {},
                        onBack = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    /**
     * The switch at the end of the row whose label is [label], the page scrolled first so that the row's last line
     * ([bottomLine], the label itself by default) is on screen: the switch is centred in its row, below the label when the
     * row has more lines. The bottom line is a text of its own where the label is not (a section title above may say
     * the same words, and then the scroll would stop with the title in view). Found by where it is — the first toggle under that line, at the right — because a section's
     * title and its only switch can share the words (the web's GitHub PR awareness does).
     */
    private fun switchOf(label: String, bottomLine: String = label): SemanticsNodeInteraction {
        compose.onAllNodes(hasScrollAction() and hasAnyDescendant(hasText(bottomLine)), useUnmergedTree = true).onFirst()
            .performScrollToNode(hasText(bottomLine))
        val lines = compose.onAllNodesWithText(label, useUnmergedTree = true).fetchSemanticsNodes().map { it.boundsInRoot }.filter { !it.isEmpty }
        check(lines.isNotEmpty()) { "no line on screen reading \"$label\"" }
        // The section's title may say the same words above the row; the row's line is the lowest of them.
        val top = lines.maxOf { it.top }
        val rightColumn = compose.onRoot().fetchSemanticsNode().size.width * 0.7f
        val switches = compose.onAllNodes(isToggleable(), useUnmergedTree = true)
        val beside = switches.fetchSemanticsNodes().withIndex()
            .map { it.index to it.value.boundsInRoot }
            .filter { (_, box) -> !box.isEmpty && box.center.y >= top + 8f && box.left >= rightColumn }
            .minByOrNull { (_, box) -> box.center.y }
        return beside?.let { switches[it.first] } ?: error("no switch beside a line reading \"$label\"")
    }

    private fun onScreen(text: String): Boolean = compose.onAllNodesWithText(text, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    // ------------------------------------------------------- the GitHub PR awareness --

    @Test
    fun `the PR awareness switch is the hub's feature and a tap asks for the other way`() {
        mount(features = awareness(false))
        switchOf(said(R.string.settings_github_pr_awareness), said(R.string.settings_github_pr_awareness_desc)).assertIsOff().assertIsEnabled().performClick()
        assertEquals(listOf(true), awarenessSets)
        assertEquals(emptyList<UpdateHubSettingsRequest>(), saved)
    }

    @Test
    fun `where the hub's environment pins the PR awareness the switch stays and says so`() {
        mount(features = awareness(true, source = "env"))
        switchOf(said(R.string.settings_github_pr_awareness), said(R.string.settings_github_pr_awareness_env_pinned)).assertIsOn().assertIsNotEnabled()
        assertTrue(onScreen(said(R.string.settings_github_pr_awareness_env_pinned)))
    }

    @Test
    fun `until the hub's features are known the PR awareness switch waits`() {
        mount(features = null)
        switchOf(said(R.string.settings_github_pr_awareness), said(R.string.settings_github_pr_awareness_desc)).assertIsOff().assertIsNotEnabled()
    }

    @Test
    fun `features that could not be read leave the PR awareness switch waiting`() {
        mount(featuresState = HubFeaturesState.Failed("boom"))
        switchOf(said(R.string.settings_github_pr_awareness), said(R.string.settings_github_pr_awareness_desc)).assertIsOff().assertIsNotEnabled()
    }

    @Test
    fun `while a change to the PR awareness is out the switch waits`() {
        mount(features = awareness(false), pending = true)
        switchOf(said(R.string.settings_github_pr_awareness), said(R.string.settings_github_pr_awareness_desc)).assertIsOff().assertIsNotEnabled()
    }

    @Test
    fun `a refused change is said under the PR awareness switch`() {
        mount(features = awareness(false), awarenessError = "database is locked")
        assertTrue(onScreen("database is locked"))
    }

    @Test
    fun `not the owner - no PR awareness and none of the hub's switches`() {
        mount(isOwner = false)
        assertFalse(onScreen(said(R.string.settings_github_pr_awareness)))
        assertFalse(onScreen(said(R.string.settings_telemetry)))
        assertFalse(onScreen(said(R.string.settings_section_summaries)))
    }

    // ---------------------------------------------------------- the peer tools --

    @Test
    fun `bots-still-may shows only while the peer tools are disabled, and its tap asks for it alone`() {
        mount(hubSettings = settings(disablePeerTools = true, botsOnly = false))
        switchOf(said(R.string.settings_peer_tools_bots_only)).assertIsOff().assertIsEnabled().performClick()
        assertEquals(listOf(UpdateHubSettingsRequest(peerToolsBotsOnly = true)), saved)
    }

    @Test
    fun `with the peer tools on for everyone there is no bots-still-may`() {
        mount(hubSettings = settings(disablePeerTools = false, botsOnly = true))
        assertFalse(onScreen(said(R.string.settings_peer_tools_bots_only)))
    }

    // ------------------------------------------------------------- telemetry --

    @Test
    fun `telemetry off turns on to level 1`() {
        mount(hubSettings = settings(level = 0))
        switchOf(said(R.string.settings_telemetry), said(R.string.settings_telemetry_desc)).assertIsOff().assertIsEnabled().performClick()
        assertEquals(listOf(UpdateHubSettingsRequest(telemetryLevel = 1)), saved)
    }

    @Test
    fun `telemetry on at any level turns off to 0`() {
        mount(hubSettings = settings(level = 2))
        switchOf(said(R.string.settings_telemetry), said(R.string.settings_telemetry_desc)).assertIsOn().assertIsEnabled().performClick()
        assertEquals(listOf(UpdateHubSettingsRequest(telemetryLevel = 0)), saved)
    }

    @Test
    fun `where the hub's environment pins the telemetry level the switch stays and says so`() {
        mount(hubSettings = settings(level = 0, source = "env"))
        switchOf(said(R.string.settings_telemetry), said(R.string.settings_telemetry_env_pinned)).assertIsOff().assertIsNotEnabled()
        assertTrue(onScreen(said(R.string.settings_telemetry_env_pinned)))
    }

    @Test
    fun `a hub that predates the telemetry level has no developer mode`() {
        mount(hubSettings = settings(level = null, source = null))
        assertFalse(onScreen(said(R.string.settings_telemetry)))
    }

    // --------------------------------------------------- the input-translation default --

    @Test
    fun `where the hub can translate, the default is a switch that asks for it alone`() {
        val can = FeaturesResponse(inputTranslation = InputTranslationFeature(available = true), githubPrAwareness = GithubPrAwarenessFeature(false, "default"))
        mount(hubSettings = settings(translate = false), features = can)
        switchOf(said(R.string.settings_translate_input_by_default), said(R.string.settings_translate_input_by_default_desc)).assertIsOff().assertIsEnabled().performClick()
        assertEquals(listOf(UpdateHubSettingsRequest(translateInputByDefault = true)), saved)
    }

    @Test
    fun `where the hub cannot translate there is no such switch`() {
        mount(hubSettings = settings(translate = true), features = FeaturesResponse(githubPrAwareness = GithubPrAwarenessFeature(false, "default")))
        assertFalse(onScreen(said(R.string.settings_translate_input_by_default)))
    }
}
