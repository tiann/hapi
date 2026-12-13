package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import app.hapi.companion.ui.theme.hapi
import androidx.compose.foundation.layout.Box
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuSeparator
import app.hapi.companion.ui.components.HapiMenuKind
import app.hapi.companion.ui.components.HapiMenuSurface
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.unit.Dp
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.home.HomeTopBar
import app.hapi.companion.feature.sessions.SessionSectionKind
import app.hapi.companion.feature.sessions.SessionSectionUi
import app.hapi.companion.feature.sessions.SessionRows
import app.hapi.companion.feature.sessions.previewRow
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.UserTextBlock
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Theme specimens: the surfaces that carry the web client's tokens most — the
 * user bubble, the Material components the app still draws with, a dialog.
 * Fake data, no hub; see `Specimen.kt` for how they are captured.
 */
@OptIn(ExperimentalRoborazziApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ThemeSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun bubbleLight() = bubble(SpecimenTheme.Light)
    @Test fun bubbleDark() = bubble(SpecimenTheme.Dark)
    @Test fun bubbleOled() = bubble(SpecimenTheme.Oled)
    @Test fun controlsLight() = controls(SpecimenTheme.Light)
    @Test fun controlsDark() = controls(SpecimenTheme.Dark)
    @Test fun controlsOled() = controls(SpecimenTheme.Oled)
    @Test fun listLight() = list(SpecimenTheme.Light)
    @Test fun listDark() = list(SpecimenTheme.Dark)
    @Test fun menuLight() = menu(SpecimenTheme.Light)
    @Test fun menuDark() = menu(SpecimenTheme.Dark)
    @Test fun actionMenuLight() = actionMenu(SpecimenTheme.Light)
    @Test fun actionMenuDark() = actionMenu(SpecimenTheme.Dark)
    @Test fun actionMenuOled() = actionMenu(SpecimenTheme.Oled)
    @Test fun dialogLight() = dialog(SpecimenTheme.Light)
    @Test fun dialogDark() = dialog(SpecimenTheme.Dark)
    @Test fun dialogOled() = dialog(SpecimenTheme.Oled)

    /**
     * Half strength is the web's `disabled:opacity-50` — the whole button, its ground included — and it follows
     * `enabled` on a button already on screen: one layer that is always there, only its alpha changing. (2026-12-05:
     * the ground used to stay at full strength outside the layer, and on a device a button that had just been
     * enabled lost its drawing altogether.) The ground is read where the button's node says its right padding is,
     * clear of the label; the half is taken from the canvas as measured next to it. (The second half of the old
     * defect — a button that had just been enabled not drawn — only ever showed on a device; the JVM draws the old
     * code right, so that half is for the walk on the emulator.)
     */
    @Test
    fun aDisabledButtonIsAtHalfStrengthAsAWhole() {
        var enabled by mutableStateOf(true)
        var variant by mutableStateOf(HapiButtonVariant.Filled)
        var view: View? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                view = LocalView.current
                Box(Modifier.size(240.dp, 80.dp).background(MaterialTheme.colorScheme.background).testTag("probe")) {
                    HapiButton("Import", onClick = {}, enabled = enabled, variant = variant)
                }
            }
        }
        fun node(tag: String) = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        fun sheet() = compose.pixelsOf(view!!, "probe")
        fun ground(): Color {
            val probe = node("probe")
            val button = node("hapi-button")
            val x = (button.positionInRoot.x + button.size.width - probe.positionInRoot.x - 6).roundToInt()
            val y = (button.positionInRoot.y + button.size.height / 2 - probe.positionInRoot.y).roundToInt()
            return Color(sheet().getPixel(x, y))
        }
        fun assertNear(expected: Color, what: String) {
            val actual = ground()
            val worst = maxOf(abs(expected.red - actual.red), abs(expected.green - actual.green), abs(expected.blue - actual.blue))
            // The software renderer rounds the half: (135,138,146) here, the exact (136,140,147) on a device. What this
            // test guards against — a ground left at full strength, a button not drawn at all — is more than 100 away.
            assertTrue(worst <= 3f / 255f, "$what: expected $expected, was $actual")
        }
        fun half(over: Color, under: Color) = Color((over.red + under.red) / 2, (over.green + under.green) / 2, (over.blue + under.blue) / 2)

        val canvas = Color(sheet().getPixel(sheet().width - 6, sheet().height / 2))
        val filled = ground()
        assertEquals(HapiTokensLight.button, filled, "an enabled button is filled with the button color")
        enabled = false
        assertNear(half(filled, canvas), "disabled: the ground itself at half strength")
        enabled = true
        assertEquals(filled, ground(), "enabled again on the same button")
        variant = HapiButtonVariant.Secondary
        val secondary = ground()
        assertEquals(HapiTokensLight.secondaryBg, secondary, "a secondary button")
        enabled = false
        assertNear(half(secondary, canvas), "a disabled secondary button")
    }

    private fun bubble(theme: SpecimenTheme) {
        compose.setContent {
            // The transcript's own margins: 12dp, no inset on the user's rows.
            Specimen(theme, margins = 12.dp) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    UserTextBlockView(prompt("u1", "Fix the failing pagination test and explain the root cause"))
                    UserTextBlockView(
                        prompt(
                            "u2",
                            "Here is the screenshot",
                            status = "failed",
                            attachments = listOf(
                                ChatAttachment(
                                    id = "a1",
                                    filename = "screenshot.png",
                                    mimeType = "image/png",
                                    size = 1024.0,
                                    path = "/uploads/screenshot.png",
                                ),
                            ),
                        ),
                    )
                    UserTextBlockView(prompt("u3", "Bend this turn while it runs", status = "sent", steered = true))
                }
            }
        }
        compose.captureSpecimen("theme-bubble", theme)
    }

    private fun controls(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme) {
                var switch by remember { mutableStateOf(true) }
                var filter by remember { mutableStateOf(true) }
                var check by remember { mutableStateOf(true) }
                Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(onClick = {}) { Text("Button") }
                        OutlinedButton(onClick = {}) { Text("Outlined") }
                        TextButton(onClick = {}) { Text("Text") }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(selected = filter, onClick = { filter = !filter }, label = { Text("Filter chip") })
                        FilterChip(selected = !filter, onClick = { filter = !filter }, label = { Text("Filter chip") })
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Switch(checked = switch, onCheckedChange = { switch = it })
                        Switch(checked = !switch, onCheckedChange = { switch = !it })
                        Checkbox(checked = check, onCheckedChange = { check = it })
                        Checkbox(checked = !check, onCheckedChange = { check = !it })
                        CircularProgressIndicator()
                    }
                    OutlinedTextField(value = "", onValueChange = {}, modifier = Modifier.fillMaxWidth(), label = { Text("Label") })
                    OutlinedTextField(
                        value = "value",
                        onValueChange = {},
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("Label") },
                        supportingText = { Text("Supporting text") },
                    )
                    HorizontalDivider(Modifier.padding(vertical = 2.dp))
                    Surface(
                        shape = MaterialTheme.shapes.medium,
                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("A card", style = MaterialTheme.typography.titleSmall)
                            Text(
                                "surfaceContainerLow, secondary text in onSurfaceVariant",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
        compose.captureSpecimen("theme-controls", theme)
    }

    /** The session list in its directory-grouped layout, with the web reference's rows. */
    private fun list(theme: SpecimenTheme) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Column(Modifier.fillMaxSize()) {
                        HomeTopBar(
                            activeHubUrl = "https://hub.example",
                            pairedHubs = listOf("https://hub.example"),
                            // The default view: no marker on the button. (The amber dot in
                            // the web's light shot is its one-time announcement of the menu,
                            // which this client does not have.)
                            hasActiveFilters = false,
                            searchExpanded = false,
                            searchQuery = "",
                            onOpenSearch = {},
                            onSearchQueryChange = {},
                            onCloseSearch = {},
                            onOpenFilters = {},
                            onSwitchHub = {},
                            onPairAnotherHub = {},
                            onOpenSettings = {},
                            onSignOut = {},
                            onNewSession = {},
                            machine = "ref-mach" to 42,
                        )
                        SessionRows(
                        // A fixed clock: the list's own minute ticker is not what this specimen looks at.
                        nowMs = System.currentTimeMillis(),
                        sections = listOf(
                            SessionSectionUi(
                                SessionSectionKind.DIRECTORY,
                                listOf(
                                    previewRow("s1", "Fix pagination cursor regression", unread = true),
                                    previewRow("s2", "发送体验:一条在途与队列面板"),
                                    previewRow("s3", "Read timing from menu and phone context bar", active = true, unread = true),
                                ),
                                title = "hapi/list-1",
                                key = "m::/hapi",
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                SessionSectionKind.DIRECTORY,
                                listOf(previewRow("s4", "fx: codex-shared-plan-available", unread = true)),
                                title = "speedcat/fx-codex-shared-plan-available",
                                key = "m::/speedcat",
                                collapsed = false,
                            ),
                            SessionSectionUi(
                                SessionSectionKind.DIRECTORY,
                                listOf(previewRow("s5", "Hidden by collapse")),
                                title = "notes/fx-codex-reasoning",
                                key = "m::/notes",
                                collapsed = true,
                            ),
                        ),
                            onOpen = { _, _ -> },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/theme-list-${theme.name.lowercase()}.png")
    }

    /**
     * The web's two kinds of menu, each where the web opens it
     * (`_style-parity/web-ref-popups/<主题>/`): the sort-and-filter view menu
     * under its button at 23,46 (`home-filter-sheet-open`), and the
     * conversation header's action menu at 214,56 (`session-menu-open`). The
     * labels are the web's own.
     */
    private fun menu(theme: SpecimenTheme) = surface(theme, "menu-view", 23.dp, 46.dp) {
        HapiMenuSurface(HapiMenuKind.View) {
            HapiMenuHeading("排序方式")
            HapiMenuItem(text = { Text("最后消息") }, checked = true, onClick = {})
            HapiMenuItem(text = { Text("创建时间") }, checked = false, onClick = {})
            HapiMenuItem(text = { Text("活跃优先") }, checked = true, onClick = {})
            HapiMenuSeparator()
            HapiMenuHeading("显示")
            HapiMenuItem(text = { Text("全部会话") }, checked = true, onClick = {})
            HapiMenuItem(text = { Text("仅活跃") }, checked = false, onClick = {})
            HapiMenuItem(text = { Text("仅已归档") }, checked = false, onClick = {})
            HapiMenuItem(text = { Text("仅未读") }, checked = false, onClick = {})
            HapiMenuItem(
                text = {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("日期")
                        Icon(HapiIcons.Chevron, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(12.dp))
                    }
                },
                leadingIcon = {},
                onClick = {},
            )
            HapiMenuItem(text = { Text("当前活跃") }, checked = false, onClick = {})
            HapiMenuItem(text = { Text("工作中") }, checked = false, onClick = {})
            HapiMenuItem(text = { Text("草稿") }, checked = false, onClick = {})
        }
    }

    private fun actionMenu(theme: SpecimenTheme) = surface(theme, "menu-actions", 214.dp, 56.dp) {
        HapiMenuSurface(HapiMenuKind.Actions) {
            HapiActionMenuHeading(text = "更多操作")
            HapiActionMenuItem(text = "重命名", icon = HapiIcons.Edit, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "复制引用", icon = HapiIcons.Copy, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "标为未读", icon = HapiIcons.Unread, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "项目置顶", icon = HapiIcons.Pin, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "全局置顶", icon = HapiIcons.Pin, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "导出对话", icon = HapiIcons.Download, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "本次打开耗时", icon = HapiIcons.Schedule, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "重新打开", icon = HapiIcons.Reopen, onClick = {})
            HapiActionMenuGap()
            HapiActionMenuItem(text = "删除", icon = HapiIcons.Trash, destructive = true, onClick = {})
        }
    }

    /** A menu surface at [x], [y] of a 412×915 canvas, on the theme's canvas color. */
    private fun surface(theme: SpecimenTheme, name: String, x: Dp, y: Dp, content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize()) {
                        Box(Modifier.offset(x = x, y = y)) { content() }
                    }
                }
            }
        }
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun dialog(theme: SpecimenTheme) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Column(Modifier.padding(24.dp)) {
                        Text("Behind the dialog", style = MaterialTheme.typography.bodyMedium)
                        Button(onClick = {}) { Text("Button") }
                    }
                }
                HapiAlertDialog(
                    onDismissRequest = {},
                    title = { Text("Delete session?") },
                    text = { Text("This removes the transcript from the hub. Attachments and session jobs go with it.") },
                    confirmButton = {
                        HapiDialogConfirmButton("Delete", onClick = {}, variant = HapiButtonVariant.Destructive)
                    },
                    dismissButton = { HapiDialogDismissButton("Cancel", onClick = {}) },
                )
            }
        }
        compose.waitForIdle()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/theme-dialog-${theme.name.lowercase()}.png")
    }

    private fun prompt(
        id: String,
        text: String,
        status: String? = null,
        steered: Boolean = false,
        attachments: List<ChatAttachment>? = null,
    ) = UserTextBlock(
        id = id,
        localId = null,
        createdAt = 0,
        invokedAt = null,
        text = text,
        attachments = attachments,
        status = status,
        originalText = null,
        meta = null,
        steered = steered,
    )
}
