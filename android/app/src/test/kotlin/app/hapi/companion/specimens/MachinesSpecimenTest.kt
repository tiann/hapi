package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.MachineListContent
import app.hapi.companion.feature.settings.RenameOutcome
import app.hapi.companion.feature.settings.SettingsPage
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The machines MachinesPage as Android draws it next to the web client's screenshots
 * of the same two machines (`_style-parity/web-ref-usage/en-light/machines-*.png`):
 * the list, a name being edited, a rename the hub refused. Also the web's
 * measurements, asserted. Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalTestApi::class)
class MachinesSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun pageLight() = capture("machines", SpecimenTheme.Light)
    @Test fun pageDark() = capture("machines", SpecimenTheme.Dark)

    /**
     * The web's MachinesPage, measured (light, English, these machines): the section
     * title at 12,133 and 24 tall, the card at 165; a row is 12px of padding
     * around at least 36px — the name at 25,178 and 20 tall, the host and
     * platform 2px below it (a 16.5px line), a hairline, then the next row.
     */
    @Test
    fun theRowsAreTheWebRows() {
        show { MachinesPage() }
        val y = box("Your machines").top.value
        assertBox("Your machines", left = 12.dp, top = 133.dp, height = 24.dp, y = y)
        assertBox("Studio Mac", left = 25.dp, top = 178.dp, height = 20.dp, y = y)
        assertBox("studio-mac.local · darwin", left = 25.dp, top = 200.dp, height = 16.5.dp, y = y)
        // `home-server` is both the second machine's name and in its subtitle.
        assertBox("home-server", left = 25.dp, top = 241.5.dp, height = 20.dp, y = y, occurrence = 0)
        assertBox("home-server · linux", left = 25.dp, top = 263.5.dp, height = 16.5.dp, y = y)
        // The name is the rename button of the web's row.
        compose.onNodeWithText("Studio Mac").assertHasClickAction()
    }

    /** Tapping the name swaps in the web's input: a 30px box where the name was, focused, its hairline the link color. */
    @Test
    fun tappingTheNameShowsTheWebInput() {
        var renamedTo: Pair<String, String>? = null
        show { MachinesPage(onRename = { id, draft -> renamedTo = id to draft; RenameOutcome.Saved }) }
        compose.onNodeWithText("Studio Mac").performClick()
        compose.waitForIdle()

        val field = tagBox("machine-name-field")
        assertClose(25.dp, field.left, "field left")
        assertClose(389.dp, field.right, "field right")
        assertClose(178.dp, field.top, "field top: where the name was")
        assertClose(30.dp, field.height(), "field height: 4 + 20 + 4 inside a hairline")
        compose.onNodeWithTag("machine-name-field-input").assertIsFocused()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/machines-editing-light.png")

        // Done on the keyboard saves what was typed — once.
        compose.onNodeWithTag("machine-name-field-input").performTextReplacement("Studio Mac 2")
        compose.onNodeWithTag("machine-name-field-input").performImeAction()
        compose.waitForIdle()
        assertEquals(STUDIO.id to "Studio Mac 2", renamedTo)
        onAllNodesWithTag("machine-name-field").assertCountEquals(0)
    }

    /** A save the hub refuses keeps the editor and says so 4px under the row. */
    @Test
    fun aRefusedRenameKeepsTheEditorAndSaysSo() {
        show { MachinesPage(onRename = { _, _ -> RenameOutcome.Failed }) }
        compose.onNodeWithText("Studio Mac").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("machine-name-field-input").performTextReplacement("Studio Macx")
        compose.onNodeWithTag("machine-name-field-input").performImeAction()
        compose.waitForIdle()

        compose.onNodeWithTag("machine-name-field").assertExists()
        // web: the row ends at 226.5, the alert is 4px below it.
        val error = tagBox("machine-rename-error")
        assertClose(230.5.dp, error.top, "error top")
        assertClose(16.dp, error.height(), "error height")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/machines-error-light.png")
    }

    /** Escape — or back, which the row answers while editing — gives the name up: nothing is sent. */
    @Test
    fun escapeGivesTheNameUp() {
        var sent = 0
        show { MachinesPage(onRename = { _, _ -> sent++; RenameOutcome.Saved }) }
        compose.onNodeWithText("Studio Mac").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("machine-name-field-input").performKeyInput { pressKey(Key.Escape) }
        compose.waitForIdle()
        onAllNodesWithTag("machine-name-field").assertCountEquals(0)
        compose.onNodeWithText("Studio Mac").assertExists()
        assertEquals(0, sent)
    }

    /** The MachinesPage with no machine online: the web's one line. */
    @Test
    fun noMachineOnlineIsOneLine() {
        show { MachinesPage(machines = emptyList()) }
        val line = box("No machines online.")
        assertClose(25.dp, line.left, "line left")
        // card top 165 + hairline 1 + padding 12
        assertClose(178.dp, line.top, "line top")
        assertClose(20.dp, line.height(), "line height")
    }

    /** The MachinesPage as `MachinesScreen` lays it out, with the machines of the web reference. */
    @Composable
    private fun MachinesPage(machines: List<Machine> = MACHINES, onRename: suspend (String, String) -> RenameOutcome = { _, _ -> RenameOutcome.Saved }) {
        SettingsPage(
            title = "Machines",
            onBack = {},
            description = "Give your machines names of your own. Only machines that are currently online are listed.",
        ) {
            MachineListContent(machines = machines, onRename = onRename)
        }
    }

    private fun capture(name: String, theme: SpecimenTheme) {
        show(theme) { MachinesPage() }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme = SpecimenTheme.Light, content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Box(Modifier.size(412.dp, 915.dp)) { content() }
            }
        }
        compose.waitForIdle()
    }

    private fun assertBox(
        text: String,
        left: Dp? = null,
        top: Dp? = null,
        height: Dp? = null,
        occurrence: Int = 0,
        y: Float? = null,
    ) {
        // [top] is a MachinesPage coordinate of the web's shot, whose title is at 133; here the MachinesPage may start elsewhere.
        val origin = if (y == null) 0f else y - 133f
        box(text, occurrence).let {
            if (left != null) assertClose(left, it.left, "$text left")
            if (top != null) assertClose(Dp(top.value + origin), it.top, "$text top")
            if (height != null) assertClose(height, it.height(), "$text height")
        }
    }

    /** Web measurements are half-pixel values and layout rounds, so: within a pixel. */
    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.height(): Dp = bottom - top

    /** Where the [occurrence]-th node showing [text] sits, in dp. */
    private fun box(text: String, occurrence: Int = 0): DpRect = compose.onAllNodesWithText(text).fetchSemanticsNodes()[occurrence].rect()

    private fun tagBox(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun onAllNodesWithTag(tag: String) = compose.onAllNodes(hasTestTag(tag), useUnmergedTree = true)

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }
}

/** The web reference's machines (shot with `webref/machines-shoot.cjs`). */
internal val STUDIO: Machine = machine(
    id = "3f2a9c1e-7b4d-4c1a-9e2f-5d6a7b8c9d0e", displayName = "Studio Mac", host = "studio-mac.local", platform = "darwin",
)
internal val SERVER: Machine = machine(
    id = "c9d8e7f6-a5b4-4321-8c7d-6e5f4a3b2c1d", host = "home-server", platform = "linux",
)
internal val MACHINES: List<Machine> = listOf(STUDIO, SERVER)

private fun machine(id: String, host: String, platform: String, displayName: String? = null): Machine = Machine(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 0,
    updatedAt = 0,
    active = true,
    activeAt = 0,
    metadata = MachineMetadata(host = host, platform = platform, happyCliVersion = "0.36.7", displayName = displayName),
    metadataVersion = 1,
    runnerState = null,
    runnerStateVersion = 0,
)
