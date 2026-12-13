package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.QuotaUiState
import app.hapi.companion.feature.settings.SAMPLE_USAGE_SUMMARY
import app.hapi.companion.feature.settings.SettingsPage
import app.hapi.companion.feature.settings.UsageQuotasSection
import app.hapi.companion.feature.settings.UsageRange
import app.hapi.companion.feature.settings.UsageRangeControl
import app.hapi.companion.feature.settings.UsageSummaryContent
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.UsageMachineQuotas
import app.hapi.protocol.wire.UsageQuotasResponse
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.IOException
import java.time.ZoneOffset
import java.time.ZonedDateTime
import kotlin.test.assertTrue

/**
 * The token-usage page as Android draws it next to the web client's own
 * screenshot of the same data (`_style-parity/web-ref-usage/en-light/usage-*.png`,
 * shot with `_style-parity/webref/usage-shoot.cjs`): the same 412×915
 * viewport, so the tops line up. Also the web's measurements, asserted.
 * Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class UsageSpecimenTest {
    @get:Rule val compose = createComposeRule()

    /** The web's viewport: to compare with `usage-top.png` of the web reference. */
    @Test fun pageLight() = page("usage", SpecimenTheme.Light, tall = false)
    @Test fun pageDark() = page("usage", SpecimenTheme.Dark, tall = false)

    /**
     * In Chinese, the web's other reference (`zh-CN-light/usage-top.png`):
     * the same page with CJK text, whose lines are taller than Latin ones.
     */
    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun pageZhLight() = page("usage-zh", SpecimenTheme.Light, tall = false)

    /**
     * The whole page, so that what the viewport hides can be compared with
     * the web's scrolled shots. The window is made as tall as the page: a
     * composable cannot be taller than the window it is composed in.
     */
    @Test
    @Config(qualifiers = "w412dp-h2915dp-xxhdpi")
    fun pageFullLight() = page("usage-full", SpecimenTheme.Light, tall = true)

    @Test
    @Config(qualifiers = "w412dp-h2915dp-xxhdpi")
    fun pageFullDark() = page("usage-full", SpecimenTheme.Dark, tall = true)

    /**
     * The web's quota block, measured (light, English, this data) and counted
     * from the top of its title: the title 24 tall with the refresh button
     * 26 tall a pixel above it, ending at 402; the card at +33; the
     * account's name at 25,+47, its chips on the same line and its address
     * ending at 389; buckets 10px apart, each a 16px label line, a 6px bar
     * and a 16.5px reset line 4px apart; then one row per account and per
     * machine that cannot report, 12px of padding and a hairline between.
     */
    @Test
    @Config(qualifiers = "w412dp-h2915dp-xxhdpi")
    fun theQuotaBlockIsTheWebBlock() {
        show(SpecimenTheme.Light, height = 2000.dp)
        val y = box("CLI account quotas").top.value
        assertBox("CLI account quotas", left = 12.dp, top = 154.dp, height = 24.dp, y = y)
        // 20px below the description, which is the web's own sentence here.
        // The title's row starts 20px below the three-line description; the title sits a pixel into it.
        assertTrue(kotlin.math.abs(20f - (box("Refresh quotas").top.value - box(WEB_DESCRIPTION).bottom.value)) <= 0.01f, "the title's row is 20px below the description")
        box("Refresh quotas").let {
            assertClose(26.dp, it.height(), "refresh button height")
            assertClose(402.dp, it.right, "refresh button right")
            assertClose(Dp(y - 1f), it.top, "refresh button top")
        }

        assertBox("Claude Code", left = 25.dp, top = 201.dp, height = 20.dp, y = y)
        // A chip is text with its own padding (and, for the plan, a hairline)
        // around it: its line is 3px — 4px — inside the pill's top edge.
        assertBox("Laptop", top = 203.dp, height = 16.5.dp, occurrence = 0, y = y)
        assertBox("Pro", top = 203.dp, height = 16.5.dp, y = y)
        assertBox("USD 10", top = 203.dp, height = 16.5.dp, y = y)
        box("mia@example.com").let {
            assertClose(389.dp, it.right, "address right")
            assertClose(Dp(y + 57f), it.centerVertically(), "address center")
        }

        assertBox("Monthly", left = 25.dp, top = 234.dp, height = 16.dp, y = y)
        assertClose(389.dp, box("43% remaining (57% used)").right, "percentages right")
        assertBox("Resets Dec 1", left = 25.dp, top = 264.dp, height = 16.5.dp, substring = true, y = y)
        assertBox("Weekly", left = 25.dp, top = 291.dp, height = 16.dp, y = y)
        assertBox("Session", left = 25.dp, top = 348.dp, height = 16.dp, y = y)

        assertBox("Codex", left = 25.dp, top = 419.dp, height = 20.dp, y = y)
        assertBox("Laptop", top = 421.dp, height = 16.5.dp, occurrence = 1, y = y)
        assertBox("Not signed in", left = 25.dp, top = 449.5.dp, height = 16.dp, y = y)
        assertBox("Desktop", left = 25.dp, top = 490.5.dp, height = 20.dp, y = y)
        assertBox("Update the runner", left = 25.dp, top = 512.5.dp, substring = true, y = y)
    }

    /**
     * The rest of the page, measured the same way: the range group's options
     * 36 tall, the first at 13,+409; the tile grid at +466 with 191px tiles
     * 8px apart, a 12/16 label then the 20/28 figure 4px below it; a daily
     * row's date in an 88px column, so its bar starts at 121 and the figure
     * ends at 389, rows 28px apart; a bar-list row of 79px — the name, the
     * bar 8px below it, the caption 4px below that.
     */
    @Test
    @Config(qualifiers = "w412dp-h2915dp-xxhdpi")
    fun theRestOfThePageIsTheWebPage() {
        show(SpecimenTheme.Light, height = 2000.dp)
        val y = box("CLI account quotas").top.value

        // The option is one node (it merges its text): its box is the web's `button[radio]`.
        assertBox("7 days", left = 13.dp, top = 563.dp, height = 36.dp, y = y)
        assertBox("All time", top = 563.dp, height = 36.dp, y = y)

        assertBox("Total tokens", left = 25.dp, top = 633.dp, height = 16.dp, y = y)
        assertBox("13M", left = 25.dp, top = 653.dp, height = 28.dp, y = y)
        assertBox("Uncached", left = 224.dp, top = 633.dp, height = 16.dp, y = y)

        val first = box("2026-08-12")
        assertBox("2026-08-12", left = 25.dp, height = 16.dp)
        val figure = box("1.2M")
        assertClose(389.dp, figure.right, "daily figure right")
        assertClose(0.dp, figure.top - first.top, "the date and the figure share their line")
        assertClose(28.dp, box("2026-08-13").top - first.top, "daily rows are 12px apart")

        val claude = box("claude")
        val caption = box("1,300 requests", substring = true)
        // caption top − name top = 20 (name) + 8 + 6 (bar) + 4
        assertClose(38.dp, caption.top - claude.top, "bar-list row: name, bar 8px below, caption 4px below that")
        assertClose(389.dp, box("8.8M").right, "bar-list figure right")
        assertClose(79.dp, box("codex").top - claude.top, "bar-list rows are 79px tall")
    }

    /**
     * The quota card's other states, as the web draws them: loading (its
     * button disabled and saying so), refused by the hub (no button, the
     * owner-only sentence), failed with nothing loaded, failed but still
     * showing what was loaded, and nothing to list.
     */
    @Test
    @Config(qualifiers = "w412dp-h1120dp-xxhdpi")
    fun quotaStatesLight() {
        // As the view model reports it: a refusal ends the loading.
        val refused = IOException("Connection refused")
        show(SpecimenTheme.Light, height = 1100.dp) {
            Specimen(SpecimenTheme.Light, margins = 11.dp) {
                Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
                    UsageQuotasSection(QuotaUiState(), onRefresh = {})
                    UsageQuotasSection(QuotaUiState(loading = false, failure = ApiError(403)), onRefresh = {})
                    UsageQuotasSection(QuotaUiState(loading = false, failure = refused), onRefresh = {})
                    UsageQuotasSection(
                        QuotaUiState(UsageQuotasResponse(SAMPLE_QUOTA_MACHINES.take(1)), loading = false, failure = refused),
                        onRefresh = {},
                    )
                    UsageQuotasSection(QuotaUiState(UsageQuotasResponse(emptyList()), loading = false), onRefresh = {})
                }
            }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/usage-states-light.png")

        compose.onNodeWithText("Loading CLI account quotas…").assertIsDisplayed()
        // The button says it is refreshing and cannot be pressed again; the cards that may refresh have it, the refused one none.
        compose.onNodeWithText("Refreshing…").assertIsNotEnabled()
        compose.onAllNodesWithText("Refresh quotas").assertCountEquals(3)
        compose.onNodeWithText("This dashboard is only available to the hub owner (default namespace).").assertIsDisplayed()
        // Failed with nothing to show: the hub's words. Failed with old quotas up: that is what it says, and they are still there.
        compose.onNodeWithText("Connection refused").assertIsDisplayed()
        compose.onNodeWithText("Refresh failed. Showing previously loaded quotas.").assertIsDisplayed()
        compose.onNodeWithText("Claude Code").assertIsDisplayed()
        compose.onAllNodesWithText("Quota unavailable").assertCountEquals(3)
        compose.onNodeWithText("No online machines with installed CLI accounts.").assertIsDisplayed()
    }

    /** The page as `UsageScreen` lays it out, with the data of the web reference. */
    @Composable
    private fun UsagePage() {
        val chinese = LocalConfiguration.current.locales[0].language == "zh"
        SettingsPage(
            title = if (chinese) "Token 用量" else "Token usage",
            onBack = {},
            description = if (chinese) WEB_DESCRIPTION_ZH else WEB_DESCRIPTION,
        ) {
            UsageQuotasSection(QUOTA_STATE, onRefresh = {})
            UsageRangeControl(selected = UsageRange.SEVEN_DAYS, onSelect = {})
            UsageSummaryContent(summary = SAMPLE_USAGE_SUMMARY)
        }
    }

    private fun page(name: String, theme: SpecimenTheme, tall: Boolean) = page(name, theme, if (tall) 2000.dp else 915.dp)

    private fun page(name: String, theme: SpecimenTheme, height: Dp) {
        show(theme, height)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    /**
     * The page in a box [height] tall and 412 wide. It cannot be taller than
     * the window (the test's `qualifiers`), so the tall shots enlarge that too.
     */
    private fun show(theme: SpecimenTheme, height: Dp = 915.dp, content: @Composable () -> Unit = { UsagePage() }) {
        compose.mainClock.autoAdvance = false
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Box(Modifier.size(412.dp, height)) { content() }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        compose.waitForIdle()
    }

    private fun assertBox(
        text: String,
        left: Dp? = null,
        top: Dp? = null,
        right: Dp? = null,
        height: Dp? = null,
        occurrence: Int = 0,
        substring: Boolean = false,
        y: Float? = null,
    ) {
        val origin = if (y == null) 0f else y - 154f
        box(text, occurrence, substring).let {
            if (left != null) assertClose(left, it.left, "$text left")
            if (top != null) assertClose(Dp(top.value + origin), it.top, "$text top")
            if (right != null) assertClose(right, it.right, "$text right")
            if (height != null) assertClose(height, it.height(), "$text height")
        }
    }

    private fun DpRect.height(): Dp = bottom - top

    /**
     * Web measurements are half-pixel values (an 11px line is 16.5px tall
     * there, 50 device pixels — 16.67dp — here), which round up to a pixel
     * over the height of the quota card: so, within a pixel and a fifth.
     */
    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        val ok = kotlin.math.abs(expected.value - actual.value) <= 1.2f
        assertTrue(ok, "$message: expected $expected, was $actual")
    }
    private fun DpRect.centerVertically(): Dp = (top + bottom) / 2

    /** Where the [occurrence]-th node showing [text] sits, in dp of the 412-wide page. */
    private fun box(text: String, occurrence: Int = 0, substring: Boolean = false): DpRect {
        val nodes = if (substring) compose.onAllNodesWithText(text, substring = true) else compose.onAllNodesWithText(text)
        val node = nodes.fetchSemanticsNodes()[occurrence]
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = node.positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + node.size.width), dp(origin.y + node.size.height))
    }
}

/** The web's own description of the page, so that the page starts where its shot does. */
private const val WEB_DESCRIPTION =
    "Tokens processed while agents are managed by HAPI. Imported earlier transcript usage is excluded; costs are not included."
private const val WEB_DESCRIPTION_ZH = "统计 Agent 由 HAPI 管理期间处理的 Token；不含导入前的历史会话用量和费用估算。"

/** The quotas of the web reference: two machines, one reporting two accounts. */
internal val SAMPLE_QUOTA_MACHINES: List<UsageMachineQuotas> = listOf(
    UsageMachineQuotas(
        machineId = "mac-laptop", machineName = "Laptop", supported = true,
        accounts = listOf(
            AgentQuotaAccount(
                agent = "claude", available = true, status = "ok",
                planLabel = "Pro", accountLabel = "mia@example.com", creditsLabel = "USD 10",
                buckets = listOf(
                    AgentQuotaBucket("Monthly", 42.75, 57.25, at(1)),
                    AgentQuotaBucket("Weekly", 88.4, 11.6, at(6)),
                    AgentQuotaBucket("Session", 4.2, 95.8, at(6)),
                ),
            ),
            AgentQuotaAccount(agent = "codex", available = true, status = "unauthenticated", buckets = emptyList()),
        ),
    ),
    UsageMachineQuotas(machineId = "desktop", machineName = "Desktop", supported = false, accounts = emptyList()),
)

/** Loaded, as after the first fetch. */
private val QUOTA_STATE: QuotaUiState = QuotaUiState(UsageQuotasResponse(SAMPLE_QUOTA_MACHINES), loading = false)

/** 09:11 PM in China, on December 1 / 6, 2026. */
private fun at(day: Int): Long = ZonedDateTime.of(2026, 12, day, 13, 11, 0, 0, ZoneOffset.UTC).toInstant().toEpochMilli()
