package app.hapi.companion.feature.chat.composer

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.MachineAgentQuotasResponse
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The quota chip over the composer (web `components/AssistantChat/AgentQuotaStatus.tsx`): which
 * windows it lists, how it counts down to a reset and colors what is little left; and as drawn —
 * the chip's one line, the popover it opens and its measures. The web's words and measures are
 * `webref/quotachip-shoot.cjs`'s (zh-CN, light, 412 × 915). Nothing here reads the clock.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class AgentQuotaChipTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    /** A fixed "now". */
    private val now = Instant.parse("2026-12-06T09:00:00Z").toEpochMilli()
    private val minutes = 60_000L

    private fun bucket(id: String, window: String?, group: String? = null, used: Double, resetsInMinutes: Long? = null, label: String = "$window window") = AgentQuotaBucket(
        label = label,
        remainingPercent = 100 - used,
        usedPercent = used,
        resetsAt = resetsInMinutes?.let { now + it * minutes },
        id = id,
        group = group,
        window = window,
    )

    /** The reference hub's runner answer (`webref/fake-runner.cjs`, `FAKE_RUNNER_QUOTAS=1`). */
    private fun answer(codexStatus: String = "ok") = MachineAgentQuotasResponse(
        accounts = listOf(
            AgentQuotaAccount(
                agent = "codex", available = true, status = codexStatus, accountLabel = "operator", planLabel = "Plus",
                buckets = listOf(
                    bucket("codex-primary", "5h", used = 42.0, resetsInMinutes = 133, label = "5h window"),
                    bucket("codex-secondary", "weekly", used = 63.4, resetsInMinutes = 3814, label = "Weekly (7d)"),
                    bucket("codex-reviews", "5h", group = "Code review", used = 8.0, resetsInMinutes = 45, label = "Code review · 5h window"),
                ),
                updatedAt = now,
            ),
            AgentQuotaAccount(
                agent = "claude", available = true, status = "ok",
                buckets = listOf(bucket("claude-5h", "5h", used = 12.0), bucket("claude-weekly", "weekly", used = 80.0)),
                updatedAt = now,
            ),
            AgentQuotaAccount(agent = "cursor", available = true, status = "unauthenticated", buckets = emptyList(), updatedAt = now),
        ),
        fetchedAt = now,
    )

    /** What the chip lists for that answer: the two account-wide windows. */
    private fun listed() = composerQuotaBuckets(answer(), "codex")

    // ---------------------------------------------------------------- the rules --

    @Test
    fun `it lists the agent's account-wide 5h and weekly windows, in that order, and nothing else`() {
        assertEquals(listOf("codex-primary", "codex-secondary"), listed().map { it.id })
        // Another agent: its own; one that is not signed in, or whose answer failed: nothing; an agent that is not there: nothing.
        assertEquals(listOf("claude-5h", "claude-weekly"), composerQuotaBuckets(answer(), "claude").map { it.id })
        assertTrue(composerQuotaBuckets(answer(), "cursor").isEmpty())
        assertTrue(composerQuotaBuckets(answer("error"), "codex").isEmpty())
        assertTrue(composerQuotaBuckets(answer(), "gemini").isEmpty())
        assertTrue(composerQuotaBuckets(null, "codex").isEmpty())
        assertTrue(composerQuotaBuckets(answer(), null).isEmpty())
        // A window the web does not name (a daily one) is not the chip's; one of the two missing leaves the other alone.
        val daily = answer().copy(
            accounts = listOf(AgentQuotaAccount(agent = "codex", available = true, status = "ok", buckets = listOf(bucket("d", "24h", used = 10.0), bucket("w", "weekly", used = 1.0)))),
        )
        assertEquals(listOf("w"), composerQuotaBuckets(daily, "codex").map { it.id })
    }

    @Test
    fun `the countdown is the two most significant units - days and hours, hours and minutes, or minutes`() {
        assertEquals("2d14h", compactCountdown((2 * 24 * 60 + 14 * 60) * minutes))
        assertEquals("2d", compactCountdown((2 * 24 * 60) * minutes))
        assertEquals("2h13m", compactCountdown((2 * 60 + 13) * minutes))
        assertEquals("35m", compactCountdown(35 * minutes))
        // A minute is the least it says, and it rounds up to one: a reset half a minute off is "in a minute".
        assertEquals("1m", compactCountdown(0))
        assertEquals("1m", compactCountdown(-5 * minutes))
        assertEquals("36m", compactCountdown(35 * minutes + 30_000))
    }

    @Test
    fun `the long countdown spells the units in the locale's words`() {
        val ms = (2 * 60 + 13) * minutes
        assertEquals("2小时13分钟", formatLongCountdown(ms, Locale.SIMPLIFIED_CHINESE))
        val english = formatLongCountdown(ms, Locale.ENGLISH)
        assertTrue(english.startsWith("2 hours") && english.endsWith("13 minutes"), english)
    }

    @Test
    fun `the reset time is written the locale's way, in the zone and hour style given`() {
        val at = Instant.parse("2026-12-06T17:41:00Z").toEpochMilli()
        assertEquals("12月7日 01:41", formatResetTime(at, Locale.SIMPLIFIED_CHINESE, ZoneOffset.ofHours(8), is24Hour = true))
        val english = formatResetTime(at, Locale.ENGLISH, ZoneOffset.UTC, is24Hour = false)
        assertEquals("Dec 6, 5:41 PM", english)
    }

    @Test
    fun `what is least left sets the tone - a fifth amber, a twentieth red`() {
        assertEquals(QuotaTone.Normal, quotaTone(58.0))
        assertEquals(QuotaTone.Normal, quotaTone(20.5))
        assertEquals(QuotaTone.Low, quotaTone(20.0))
        assertEquals(QuotaTone.Low, quotaTone(5.5))
        assertEquals(QuotaTone.Critical, quotaTone(5.0))
        assertEquals(QuotaTone.Critical, quotaTone(0.0))
        // The web's literals: Tailwind's `amber-500` and `red-500`; else the hint color it is given.
        assertEquals(HapiPalette.amber500, quotaTextColor(QuotaTone.Low, HapiPalette.blue500))
        assertEquals(HapiPalette.red500, quotaTextColor(QuotaTone.Critical, HapiPalette.blue500))
        assertEquals(HapiPalette.blue500, quotaTextColor(QuotaTone.Normal, HapiPalette.blue500))
    }

    @Test
    fun `the chip says each window's figure, rounded, and how long until it resets while that is ahead`() {
        assertEquals(listOf("5h 42% (2h13m)", "7d 63% (2d15h)"), quotaChipParts(listed(), now).map { it.text })
        // No reset time given, or one that has passed: the figure alone.
        assertEquals(listOf("5h 42%", "7d 63%"), quotaChipParts(listed().map { it.copy(resetsAt = null) }, now).map { it.text })
        assertEquals(listOf("5h 42%", "7d 63%"), quotaChipParts(listed(), now + 7L * 24 * 60 * minutes).map { it.text })
        // Half rounds up, as the web's `Math.round` does.
        assertEquals("5h 43%", quotaChipParts(listOf(bucket("x", "5h", used = 42.5)), now).single().text)
    }

    // ---------------------------------------------------------------- as drawn --

    /** The chip as the status bar draws it. */
    private fun mountChip() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Box(Modifier.padding(top = 400.dp)) {
                    AgentQuotaChip(parts = quotaChipParts(listed(), now), buckets = listed(), minRemainingPercent = 36.6, now = now)
                }
            }
        }
        compose.waitForIdle()
    }

    private fun DpRect.width() = right - left
    private fun DpRect.height() = bottom - top
    private fun near(expected: Float, got: androidx.compose.ui.unit.Dp, what: String, tolerance: Float = 0.5f) =
        assertTrue(kotlin.math.abs(got.value - expected) <= tolerance, "$what: $got, expected $expected")

    @Test
    fun `the chip is one line - the first window's figure and countdown - saying them both to accessibility services`() {
        mountChip()
        compose.onNodeWithTag("chat-composer-quota").assertTextEquals("5h 42% (2h13m)")
        compose.onNodeWithTag("chat-composer-quota").assertContentDescriptionEquals("CLI account quotas: 5h 42% (2h13m) · 7d 63% (2d15h)")
        // A 16 line, as the web's (`leading-4`); and nothing is open until it is touched.
        assertEquals(16.dp, compose.onNodeWithTag("chat-composer-quota").getBoundsInRoot().height())
        compose.onNodeWithTag("chat-quota-popover").assertDoesNotExist()
    }

    @Test
    fun `touched, it opens the popover over the chip - each window's name and figure`() {
        mountChip()
        compose.onNodeWithTag("chat-composer-quota").performClick()
        compose.onNodeWithTag("chat-quota-popover").assertIsDisplayed()
        compose.onNodeWithText("5h window").assertExists()
        compose.onNodeWithText("42% used").assertExists()
        compose.onNodeWithText("Weekly (7d)").assertExists()
        compose.onNodeWithText("63% used").assertExists()
    }

    @Test
    fun `the popover goes over the chip, its left edge at the chip's and 6 above it, or under it when there is no room`() {
        val window = IntSize(1236, 2745)
        val popup = IntSize(864, 346)
        // A chip 400dp down, 100 in: the popover's bottom edge is 6dp (18px) above its top, at its left edge.
        assertEquals(IntOffset(100, 1200 - 346 - 18), quotaPopoverPosition(IntRect(100, 1200, 220, 1248), window, popup, margin = 24, gap = 18))
        // A chip at the top of the window: under it, 6 below its bottom edge.
        assertEquals(IntOffset(100, 72 + 18), quotaPopoverPosition(IntRect(100, 24, 220, 72), window, popup, margin = 24, gap = 18))
        // Never nearer than 8 (24px) to an edge of the window: at the left, and at the right.
        assertEquals(IntOffset(24, 1200 - 346 - 18), quotaPopoverPosition(IntRect(0, 1200, 120, 1248), window, popup, margin = 24, gap = 18))
        assertEquals(1236 - 864 - 24, quotaPopoverPosition(IntRect(1200, 1200, 1236, 1248), window, popup, margin = 24, gap = 18).x)
    }

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `the popover's measures are the web's - 288 wide, each window a 15 line, 4, a bar of 6, 4, a 14 line, the windows 12 apart`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AgentQuotaPopoverBody(buckets = listed(), now = now, modifier = Modifier.width(288.dp), zone = ZoneOffset.UTC, locale = Locale.SIMPLIFIED_CHINESE, is24Hour = true)
            }
        }
        compose.waitForIdle()
        val popover = compose.onNodeWithTag("chat-quota-popover").getBoundsInRoot()
        near(288f, popover.width(), "the web's 18rem")
        near(115.5f, popover.height(), "the web's 115.5: a border, 8, a window of 42.75, 12, another, 8, a border")

        // The first window: its name and its figure on one line — 13 in (a border and 12), the figure at the other end.
        val name = compose.onNodeWithText("5h window").getBoundsInRoot()
        val figure = compose.onNodeWithText("已用 42%").getBoundsInRoot()
        near(13f, name.left - popover.left, "13 in")
        near(15f, name.height(), "a 12/15 line")
        near(9f, name.top - popover.top, "a border and 8 under the top")
        near(13f, popover.right - figure.right, "the figure 13 from the end")
        assertEquals(name.top, figure.top)
        // 4 under it the bar: as wide as the box is inside, 6 tall, filled by the 42 % used.
        val track = compose.onAllNodesWithTag("chat-quota-bar", useUnmergedTree = true)[0].getBoundsInRoot()
        assertEquals(popover.left + 13.dp, track.left)
        near(262f, track.width(), "288 less the borders and the 12 at either side")
        near(6f, track.height(), "the bar is 6 tall")
        near(4f, track.top - name.bottom, "4 under the name's line (gap-1)")
        val fill = compose.onAllNodesWithTag("chat-quota-bar-fill", useUnmergedTree = true)[0].getBoundsInRoot()
        near(110f, fill.width(), "42 % of 262 = 110.04 (the web: 110)")
        assertEquals(track.top, fill.top)
        // 4 under the bar, when it resets: the long countdown, a dot, the time (the zone and hour style given).
        val reset = compose.onNodeWithText("还有 2小时13分钟 重置 · 12月6日 11:13").getBoundsInRoot()
        near(13.75f, reset.height(), "an 11/13.75 line")
        near(4f, reset.top - track.bottom, "4 under the bar")
        // The second window 12 under the first (gap-3), with its own figure and bar.
        val second = compose.onNodeWithText("Weekly (7d)").getBoundsInRoot()
        near(12f, second.top - reset.bottom, "the windows are 12 apart")
        val secondFill = compose.onAllNodesWithTag("chat-quota-bar-fill", useUnmergedTree = true)[1].getBoundsInRoot()
        near(166f, secondFill.width(), "63 % of 262 = 165.06 (the web: 166.1 for 63.4 %)")
        // 3814 minutes on from the fixed now: 2 days, 15 hours and 34 minutes.
        compose.onNodeWithText("还有 2天15小时 重置 · 12月9日 00:34").assertExists()
    }

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `a window whose reset time has passed says it is resetting now, and one without a reset time says nothing of it`() {
        val passed = bucket("p", "5h", used = 90.0, resetsInMinutes = -3, label = "5h window")
        val none = bucket("n", "weekly", used = 1.0, resetsInMinutes = null, label = "Weekly (7d)")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AgentQuotaPopoverBody(buckets = listOf(passed, none), now = now, modifier = Modifier.width(288.dp), zone = ZoneOffset.UTC, locale = Locale.SIMPLIFIED_CHINESE, is24Hour = true)
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("即将重置 · 12月6日 08:57").assertExists()
        compose.onNodeWithText("Weekly (7d)").assertExists()
        assertEquals(2, compose.onAllNodesWithTag("chat-quota-bar", useUnmergedTree = true).fetchSemanticsNodes().size)
    }
}
