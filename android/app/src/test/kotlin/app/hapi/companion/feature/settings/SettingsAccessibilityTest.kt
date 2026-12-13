package app.hapi.companion.feature.settings

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelectable
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.QuotaAutoRefreshState
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6b — the settings controls as assistive tech finds them.
 *
 * The web wraps a switch's `<input>` in its `<label>` and names a choice group
 * with `role="radiogroup" aria-label`; these tests pin the native equivalents:
 * a switch row is one `switch` target that reads its name, its note and its
 * state and flips from anywhere on the row, and a choice group is one named
 * collection whose cells are radio buttons numbered `n of m` and reachable
 * with the arrow keys.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SettingsAccessibilityTest {
    @get:Rule val compose = createComposeRule()

    private val app = ApplicationProvider.getApplicationContext<android.content.Context>()

    // ------------------------------------------------------------- switch rows --

    @Test
    fun `a switch row is one target that reads its name, its note and its state`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    SettingsSwitchRow(
                        label = "Session preview",
                        description = "Shows the last line of the session",
                        checked = true,
                        onCheckedChange = {},
                    )
                }
            }
        }

        // One place to land: the row. The thumb inside it keeps its look but is
        // out of the accessibility tree, so a reader does not meet an unnamed
        // switch beside the named one.
        compose.onNode(isToggleable() and hasText("Session preview")).assertExists()
        compose.onNode(isToggleable() and SemanticsMatcher.expectValue(SemanticsProperties.HideFromAccessibility, Unit))
            .assertExists()

        val row = compose.onNode(hasText("Session preview") and isToggleable() and hasClickAction())
        row.assertIsOn().assertIsEnabled()
        row.assertTextContains("Session preview")
        row.assertTextContains("Shows the last line of the session")
        row.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
    }

    @Test
    fun `a tap on the label line flips the row - the whole row is the switch`() {
        val checked = mutableStateOf(false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    SettingsSwitchRow(
                        label = "Session preview",
                        description = "Shows the last line of the session",
                        checked = checked.value,
                        onCheckedChange = { checked.value = it },
                    )
                }
            }
        }

        compose.onNode(hasText("Session preview") and isToggleable()).assertIsOff().performClick()
        compose.runOnIdle { assertEquals(true, checked.value) }
        compose.onNode(hasText("Session preview") and isToggleable()).assertIsOn()

        // And back, from the note under the label — still the same target.
        compose.onNode(hasText("Shows the last line of the session") and isToggleable()).performClick()
        compose.runOnIdle { assertEquals(false, checked.value) }
        compose.onNode(hasText("Session preview") and isToggleable()).assertIsOff()
    }

    @Test
    fun `a switch the hub pins still reads its state but does not answer`() {
        var changes = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    SettingsSwitchRow(
                        label = "Telemetry",
                        description = "Set by the hub's environment",
                        checked = true,
                        onCheckedChange = { changes++ },
                        enabled = false,
                    )
                }
            }
        }

        val row = compose.onNode(hasText("Telemetry") and isToggleable())
        row.assertIsOn().assertIsNotEnabled().assertTextContains("Set by the hub's environment")
        compose.runOnIdle { assertEquals(0, changes) }
    }

    @Test
    fun `the quota auto-refresh row is the switch, named and with its state`() {
        val toggles = mutableListOf<Boolean>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Column {
                    UsageQuotaAutoRefreshSection(
                        state = QuotaAutoRefreshState(enabled = true, loading = false),
                        onCheckedChange = { toggles += it },
                        onRetry = {},
                    )
                }
            }
        }

        val label = app.getString(R.string.quota_auto_refresh_label)
        val row = compose.onNode(hasText(label) and isToggleable() and hasClickAction())
        row.assertIsOn().assertIsEnabled()
        row.assertTextContains(app.getString(R.string.quota_auto_refresh_desc))
        row.performClick()
        compose.runOnIdle { assertEquals(listOf(false), toggles) }
    }

    // ------------------------------------------------------------ choice groups --

    private fun mountChoices(selected: MutableState<String>, picked: MutableList<String>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Box(Modifier.width(360.dp)) {
                    Column {
                        SettingsChoiceGroup(
                            label = "Color theme",
                            options = listOf(
                                SettingsChoice(value = "alpha", label = "Alpha"),
                                SettingsChoice(value = "beta", label = "Beta"),
                                SettingsChoice(value = "gamma", label = "Gamma"),
                            ),
                            selected = selected.value,
                            onSelect = { picked += it; selected.value = it },
                        )
                    }
                }
            }
        }
    }

    private fun group() = compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.SelectableGroup, Unit))

    /** The cells in reading order, as the tree holds them: the focused one only says so unmerged. */
    private fun cells() = compose.onAllNodes(isSelectable(), useUnmergedTree = true)

    @Test
    fun `a choice group is one named collection whose cells say which of how many`() {
        mountChoices(mutableStateOf("beta"), mutableListOf())

        group()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("Color theme")))
            .assert(
                SemanticsMatcher("one collection of three, in reading order") { node ->
                    val info = node.config[SemanticsProperties.CollectionInfo]
                    info.rowCount == 1 && info.columnCount == 3
                },
            )

        // Three radio buttons, each numbered in reading order — what a reader
        // turns into "2 of 3".
        compose.onAllNodes(isSelectable() and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
            .assertCountEquals(3)
        listOf(0, 1, 2).forEach { index ->
            compose.onAllNodes(isSelectable())[index]
                .assert(
                    SemanticsMatcher("cell number ${index + 1} of 3") { node ->
                        val info = node.config[SemanticsProperties.CollectionItemInfo]
                        info.rowIndex == 0 && info.columnIndex == index &&
                            info.rowSpan == 1 && info.columnSpan == 1
                    },
                )
        }

        // The chosen one says so, and only it.
        compose.onAllNodes(isSelectable())[1].assertIsSelected()
        compose.onAllNodes(isSelectable())[0].assertIsNotSelected()
        compose.onAllNodes(isSelectable())[2].assertIsNotSelected()
    }

    @Test
    fun `a cell is picked by a tap and the choice moves`() {
        val selected = mutableStateOf("alpha")
        val picked = mutableListOf<String>()
        mountChoices(selected, picked)

        compose.onNode(hasText("Gamma") and isSelectable()).performClick()
        compose.runOnIdle {
            assertEquals(listOf("gamma"), picked)
            assertEquals("gamma", selected.value)
        }
        compose.onAllNodes(isSelectable())[2].assertIsSelected()
    }

    @Test
    fun `each cell is a focusable radio the keyboard and the D-pad can land on`() {
        mountChoices(mutableStateOf("alpha"), mutableListOf())

        // Arrow-key focus search only ever lands on something that can take the
        // keyboard's focus; a radio that cannot is a radio no D-pad can reach.
        compose.onAllNodes(isSelectable()).assertCountEquals(3)
        listOf(0, 1, 2).forEach { index ->
            compose.onAllNodes(isSelectable())[index]
                .assert(SemanticsMatcher.keyIsDefined(SemanticsActions.RequestFocus))
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
        }
    }
}
