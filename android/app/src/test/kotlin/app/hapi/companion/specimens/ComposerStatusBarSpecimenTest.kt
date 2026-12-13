package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.ContextUsageIndicator
import app.hapi.companion.feature.chat.ContextUsageWarning
import app.hapi.companion.feature.chat.composer.ChatComposer
import app.hapi.companion.feature.chat.composer.ComposerStatus
import app.hapi.companion.feature.chat.composer.ComposerStatusBar
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.ReadingColumn
import app.hapi.protocol.catalog.PermissionMode
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The line above the composer (the web's `StatusBar`) in each state it can be
 * in, and the composer strip at screen width. Fake data, no hub; see
 * `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerStatusBarSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun linesLight() = lines(SpecimenTheme.Light)
    @Test fun linesDark() = lines(SpecimenTheme.Dark)
    @Test fun linesOled() = lines(SpecimenTheme.Oled)
    @Test fun composerLight() = composer(SpecimenTheme.Light)
    @Test fun composerDark() = composer(SpecimenTheme.Dark)

    /** The web reference boxes, measured at 412px: 388 wide; 20 high, or 22 once the context meter hangs lower. */
    @Test fun theLineIsTheWebBox() {
        show(SpecimenTheme.Light) {
            Column {
                ComposerStatusBar(
                    connected = false,
                    status = ComposerStatus(contextUsage = context("73k", "190k", 38), effortLabel = "default"),
                )
                ComposerStatusBar(connected = true, status = ComposerStatus())
            }
        }
        val lines = compose.onAllNodesWithTag("chat-composer-status")
        lines[0].assertWidthIsEqualTo(388.dp).assertHeightIsAtLeast(22.dp)
        // …but never a whole pixel more (the meter hangs 6px under the baseline).
        check(with(compose.density) { lines[0].fetchSemanticsNode().boundsInRoot.height.toDp() } < 23.dp) { "line is too tall" }
        lines[1].assertWidthIsEqualTo(388.dp).assertHeightIsEqualTo(20.dp)
        // Inside the context figure's merged node.
        compose.onNodeWithTag("chat-composer-context-meter", useUnmergedTree = true).assertWidthIsEqualTo(40.dp)
            .assertHeightIsEqualTo(4.dp)
    }

    @Test fun theSettingsKeepTheirWidthWhileTheContextFigureGivesWay() {
        show(SpecimenTheme.Light) {
            Column {
                ComposerStatusBar(
                    connected = true,
                    status = ComposerStatus(
                        contextUsage = context("123k", "1.0M", 12),
                        effortLabel = "default",
                        fastMode = true,
                        modeLabel = "plan",
                        permissionMode = PermissionMode.AcceptEdits,
                    ),
                )
                // A longer word leaves less room: the figure shrinks, the
                // settings stay whole. (A fixed word, not the random one.)
                ComposerStatusBar(
                    connected = true,
                    status = ComposerStatus(
                        pendingRequests = 1,
                        pendingRequestKinds = listOf("input"),
                        contextUsage = context("123k", "1.0M", 12),
                        effortLabel = "default",
                        fastMode = true,
                        modeLabel = "plan",
                        permissionMode = PermissionMode.AcceptEdits,
                    ),
                )
            }
        }
        val lines = bounds("chat-composer-status")
        val rights = bounds("chat-composer-status-right")
        val contexts = bounds("chat-composer-context")
        // Both lines carry the same settings, ending 8px inside the line.
        check(lines.zip(rights).all { (line, right) -> line.right - right.right == 8.dp }) {
            "settings end at ${lines.zip(rights).map { (l, r) -> l.right - r.right }}"
        }
        check(rights[0].w == rights[1].w) { "settings widths ${rights.map { it.w }}" }
        // `justify-between`: at least 8px between the figure and the settings.
        check(rights.zip(contexts).all { (right, context) -> right.left - context.right >= 8.dp }) {
            "gaps ${rights.zip(contexts).map { (r, c) -> r.left - c.right }}"
        }
        // The word grew ("Awaiting your answer" against "online"), so the figure shrank by as much.
        check(contexts[1].w < contexts[0].w) { "figure widths ${contexts.map { it.w }}" }
    }

    private fun lines(theme: SpecimenTheme) = capture("status-line", theme) {
        Column(Modifier.padding(top = 8.dp)) {
            Line(connected = true, status = ComposerStatus())
            Line(connected = false, status = ComposerStatus())
            Line(connected = true, status = ComposerStatus(contextUsage = context("73k", "190k", 38), effortLabel = "default"))
            // The web reference's own state (`fx-claude-tool-use-result-pair`).
            Line(connected = false, status = ComposerStatus(contextUsage = context("73k", "190k", 38), effortLabel = "default"))
            Line(connected = true, status = ComposerStatus(contextUsage = context("45k", null, null)))
            Line(connected = true, status = ComposerStatus(thinking = true, contextUsage = context("150k", "200k", 75), effortLabel = "max"))
            Line(connected = true, status = ComposerStatus(thinking = true, pendingRequests = 1, pendingRequestKinds = listOf("permission")))
            Line(connected = true, status = ComposerStatus(pendingRequests = 1, pendingRequestKinds = listOf("input")))
            Line(
                connected = true,
                status = ComposerStatus(
                    pendingRequests = 3,
                    contextUsage = context("185k", "200k", 93),
                    effortLabel = "default",
                    fastMode = true,
                    modeLabel = "plan",
                    permissionMode = PermissionMode.AcceptEdits,
                ),
            )
            Line(connected = true, status = ComposerStatus(backgroundTasks = 2, effortLabel = "default"))
            Line(connected = false, status = ComposerStatus(restoring = true, effortLabel = "default"))
        }
    }

    /** The chat screen's bottom bar: the composer strip is `px-3`, so the line starts at x = 12 and is 388 wide. */
    @Test fun theStripSitsTwelvePixelsIn() {
        show(SpecimenTheme.Light) { Composer(connected = false, status = ComposerStatus()) }
        val line = bounds("chat-composer-status").single()
        check(line.left == 12.dp && line.right == 400.dp && line.w == 388.dp) { "line at $line" }
    }

    private fun composer(theme: SpecimenTheme) = capture("status-composer", theme) {
        Column(Modifier.padding(top = 4.dp)) {
            Composer(connected = false, status = ComposerStatus(contextUsage = context("73k", "190k", 38), effortLabel = "default"))
            Composer(
                connected = true,
                text = "Run the tests",
                canSteer = true,
                status = ComposerStatus(
                    thinking = true,
                    contextUsage = context("152k", "200k", 76),
                    effortLabel = "high",
                    permissionMode = PermissionMode.Plan,
                ),
            )
        }
    }

    @Composable
    private fun Composer(
        connected: Boolean,
        status: ComposerStatus,
        text: String = "",
        canSteer: Boolean = false,
    ) {
        ChatComposer(
            state = ComposerUiState(text = text, isSending = false, canSteer = canSteer),
            onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
            connected = connected,
            status = status,
        )
    }

    @Composable
    private fun Line(connected: Boolean, status: ComposerStatus) {
        ComposerStatusBar(connected = connected, status = status)
    }

    /** Where every node with the tag sits, in dp (the node of `chat-composer-status` is the web's box, padding included). */
    private fun bounds(tag: String): List<DpRect> = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().map { node ->
        val rect = node.boundsInRoot
        with(compose.density) { DpRect(rect.left.toDp(), rect.top.toDp(), rect.right.toDp(), rect.bottom.toDp()) }
    }

    private val DpRect.w: Dp get() = right - left

    /** The theme on the screen's own geometry: 412 wide, the composer strip's 12dp margins. */
    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        // A pulsing dot is never idle: the clock is turned by hand instead.
        compose.mainClock.autoAdvance = false
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    ReadingColumn(horizontal = 12.dp) { Box(Modifier.padding(top = 4.dp)) { content() } }
                }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        compose.waitForIdle()
    }

    private fun capture(name: String, theme: SpecimenTheme, content: @Composable () -> Unit) {
        show(theme, content)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun context(used: String, budget: String?, percent: Int?) = ContextUsageIndicator(
        used = used,
        budget = budget,
        usedPercent = percent,
        remainingPercent = percent?.let { 100 - it },
        warning = when {
            percent == null -> ContextUsageWarning.NORMAL
            percent >= 90 -> ContextUsageWarning.CRITICAL
            percent >= 70 -> ContextUsageWarning.ELEVATED
            else -> ContextUsageWarning.NORMAL
        },
    )
}
