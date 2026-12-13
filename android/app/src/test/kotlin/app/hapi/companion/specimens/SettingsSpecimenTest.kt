package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.AppFontScale
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ChatSurfaceColor
import app.hapi.companion.feature.settings.ComposerEnterBehavior
import app.hapi.companion.feature.settings.DictationSettingsUiState
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.feature.settings.HubInfoState
import app.hapi.companion.feature.settings.HubSettingsState
import app.hapi.companion.feature.settings.MachineListContent
import app.hapi.companion.feature.settings.RenameOutcome
import app.hapi.companion.feature.settings.SessionHeaderMetadata
import app.hapi.companion.feature.settings.SessionListStatusMode
import app.hapi.companion.feature.settings.SettingsChatContent
import app.hapi.companion.feature.settings.SettingsChoice
import app.hapi.companion.feature.settings.SettingsChoiceGroup
import app.hapi.companion.feature.settings.SettingsDisplayContent
import app.hapi.companion.feature.settings.SettingsGeneralContent
import app.hapi.companion.feature.settings.SettingsHubCatalog
import app.hapi.companion.feature.settings.SettingsHubContent
import app.hapi.companion.feature.settings.SettingsHubState
import app.hapi.companion.feature.settings.SettingsIndexRow
import app.hapi.companion.feature.settings.SettingsPage
import app.hapi.companion.feature.settings.ThemeMode
import app.hapi.companion.feature.settings.ThemeSettings
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.HubSettings
import app.hapi.companion.ui.theme.HapiTheme
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The settings pages as Android draws them next to the web's own screenshots
 * (`_style-parity/web-ref/light/settings-*-top.png`): the same 412×915
 * viewport, so the tops line up. Also the web's measurements, asserted.
 * Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SettingsSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun hubLight() = hub("settings-hub", SpecimenTheme.Light)
    @Test fun hubDark() = hub("settings-hub", SpecimenTheme.Dark)
    @Test fun generalLight() = general("settings-general", SpecimenTheme.Light)
    @Test fun generalDark() = general("settings-general", SpecimenTheme.Dark)
    @Test fun displayLight() = display("settings-display", SpecimenTheme.Light)
    @Test fun displayDark() = display("settings-display", SpecimenTheme.Dark)
    @Test fun chatLight() = chat("settings-chat", SpecimenTheme.Light)
    @Test fun chatDark() = chat("settings-chat", SpecimenTheme.Dark)

    @Test fun machinesLight() = page("settings-machines", SpecimenTheme.Light) {
        SettingsPage(title = "Devices", onBack = {}, description = "Give your machines names of your own.") {
            MachineListContent(machines = emptyList(), onRename = { _, _ -> RenameOutcome.Saved })
        }
    }

    /** The web's settings header, measured: 56px tall over a hairline; the title starts 52px in. */
    @Test fun theHeaderIsTheWebRow() {
        show(SpecimenTheme.Light) {
            SettingsPage(title = "Settings", onBack = {}, description = "Choose a category.") {
                Box(Modifier.size(1.dp))
            }
        }
        assertEquals(52f, box("Settings").left.value, 0.01f, "the title's left edge")
        assertEquals(57f, (tagBox("settings-header").bottom - tagBox("settings-header").top).value, 0.01f, "56px over a hairline")
        val description = box("Choose a category.")
        assertEquals(12f, description.left.value, 0.01f, "the page's left padding")
        assertEquals(73f, description.top.value, 0.01f, "16px below the header")
    }

    /** The web's index row: 46px of text inside 12px of padding, the name 12px in. */
    @Test fun anIndexRowIsTheWebBox() {
        show(SpecimenTheme.Light) {
            SettingsIndexRow(label = "General", description = "Simplified Chinese", onClick = {}, modifier = Modifier.testTag("row"))
        }
        compose.onNodeWithTag("row").assertHeightIsEqualTo(70.dp).assertWidthIsEqualTo(412.dp)
        // The row merges its two lines into one node; the lines themselves are in the unmerged tree.
        assertEquals(12f, box("General", unmerged = true).left.value, 0.01f)
        val description = box("Simplified Chinese", unmerged = true)
        assertEquals(12f, description.left.value, 0.01f)
        assertEquals(46f, description.bottom.value - box("General", unmerged = true).top.value, 0.01f, "24 + 2 + 20")
    }

    /** The web's choice grid: two 190px columns 8px apart, the first 12px in; a short last row keeps the columns. */
    @Test fun aChoiceGridIsTheWebGrid() {
        var picked: String? = null
        show(SpecimenTheme.Light) {
            SettingsChoiceGroup(
                label = "Appearance",
                options = listOf("A", "B", "C").map { SettingsChoice(value = it, label = it) },
                selected = "B",
                onSelect = { picked = it },
            )
        }
        val a = box("A")
        val b = box("B")
        val c = box("C")
        assertEquals(12f, a.left.value, 0.01f, "the first cell, 12px in")
        assertEquals(210f, b.left.value, 0.01f, "the second column: 12 + 190 + 8")
        assertEquals(190f, (a.right - a.left).value, 0.01f, "(412 - 24 - 8) / 2")
        assertEquals(38f, (a.bottom - a.top).value, 0.01f, "cells are 38px tall")
        assertEquals(12f, c.left.value, 0.01f, "the last row keeps the first column")
        assertEquals(46f, c.top.value - a.top.value, 0.01f, "a 38px row, then 8px")
        compose.onNodeWithText("C").performClick()
        assertEquals("C", picked)
    }

    // ---------------------------------------------------------------- pages --

    private fun hub(name: String, theme: SpecimenTheme) = page(name, theme) {
        SettingsHubContent(
            entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = true)),
            onOpenCategory = {},
            onBack = {},
        )
    }

    private fun general(name: String, theme: SpecimenTheme) = page(name, theme) {
        SettingsGeneralContent(
            theme = ThemeSettings(mode = ThemeMode.LIGHT, dynamicColor = false),
            language = AppLanguage.ENGLISH,
            hubUrl = "https://hub.example",
            hubInfo = HubInfoState.Loaded(HubHealthResponse(status = "ok", protocolVersion = 1)),
            isOwner = true,
            hubSettings = HubSettingsState.Loaded(
                HubSettings(
                    sessionSummaryContract = true,
                    sessionSummaryInChat = false,
                    autoTitlePerTurn = false,
                    disablePeerTools = false,
                ),
            ),
            hubSettingsSaveError = null,
            onUpdateHubSettings = {},
            onOpenMachines = {},
            onSetThemeMode = {},
            onSetDynamicColor = {},
            onSetPreset = {},
            onSetLanguage = {},
            onRetryHubInfo = {},
            onBack = {},
        )
    }

    private fun display(name: String, theme: SpecimenTheme) = page(name, theme) {
        SettingsDisplayContent(
            settings = DisplaySettings(
                sessionPreviewLimit = 12,
                sessionListStatusMode = SessionListStatusMode.DETAILED,
                headerMetadata = SessionHeaderMetadata(createdAt = true),
                fontScale = AppFontScale.L,
            ),
            onSetSessionPreviewLimit = {},
            onSetPinInProgressSessions = {},
            onSetSessionListStatusMode = {},
            onSetFontScale = {},
            onSetHeaderMetadata = {},
            onBack = {},
        )
    }

    private fun chat(name: String, theme: SpecimenTheme) = page(name, theme) {
        SettingsChatContent(
            settings = ChatSettings(
                enterBehavior = ComposerEnterBehavior.SEND,
                reasoningCollapsed = false,
                toolGroupBackground = ChatSurfaceColor.SOFT_BLUE,
            ),
            onSetEnterBehavior = {},
            onSetReasoningCollapsed = {},
            onSetToolCardsCollapsed = {},
            onSetToolGroupBackground = {},
            onSetUserMessageBackground = {},
            onSetConciseView = {},
            onBack = {},
        )
    }

    /** The web's viewport: 412×915, nothing around the page. */
    private fun page(name: String, theme: SpecimenTheme, content: @Composable () -> Unit) {
        show(theme, content)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.mainClock.autoAdvance = false
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Box(Modifier.size(412.dp, 915.dp)) { content() }
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        compose.waitForIdle()
    }

    /** Where the node showing [text] sits, in dp of the 412-wide viewport. */
    private fun box(text: String, unmerged: Boolean = false): DpRect =
        compose.onNodeWithText(text, useUnmergedTree = unmerged).fetchSemanticsNode().boundsInRoot.toDpRect()

    private fun tagBox(tag: String): DpRect =
        compose.onNodeWithTag(tag).fetchSemanticsNode().boundsInRoot.toDpRect()

    /** Pixels to dp at the test's density (3px to a dp). */
    private fun androidx.compose.ui.geometry.Rect.toDpRect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        return DpRect(dp(left), dp(top), dp(right), dp(bottom))
    }
}
