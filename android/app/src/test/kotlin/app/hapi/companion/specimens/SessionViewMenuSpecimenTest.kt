package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.home.HomeTopBar
import app.hapi.companion.feature.sessions.MachineFilterUi
import app.hapi.companion.feature.sessions.SessionDateRange
import app.hapi.companion.feature.sessions.SessionListStatus
import app.hapi.companion.feature.sessions.SessionListUiState
import app.hapi.companion.feature.sessions.SessionViewMenu
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.time.LocalDate
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The session list's sort and filter menu as the home header opens it —
 * measured, and its looks checked against the web's, in
 * `_style-parity/web-ref/popups/`: `home-view-menu-default-open.png`, and
 * `home-view-menu-open.png` for a view that differs from its default. Both
 * were shot with two machines, as these are.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class SessionViewMenuSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val today = LocalDate.of(2026, 11, 30).toEpochDay()

    /** What the menu was told to do. */
    private class Choices {
        var sort: SessionListSort? = null
        var activeFirst: Boolean? = null
        var status: SessionListStatus? = null
        var unread: Boolean? = null
        var machine: String? = null
        var clears = 0
        var range: Pair<Long, Long>? = null
        var dismissed = 0
        var resets = 0
    }

    /** Two machines, named as the web's reference names them. */
    private fun state(sort: SessionListSort = SessionListSort.LastMessage, dateRange: SessionDateRange? = null) = SessionListUiState(
        rows = emptyList(),
        machineFilters = listOf(MachineFilterUi("ref-machine", "ref-mach", 31), MachineFilterUi("ref-laptop", "ref-lapt", 11)),
        activeMachineFilter = null,
        isRefreshing = false,
        hasLoaded = true,
        isOffline = false,
        dateRange = dateRange,
        dateActivityEpochDays = (0L..20L step 2).map { today - it }.toSet(),
        order = SessionListOrder(sort = sort, activeFirst = true),
    )

    /**
     * The sort and filter menu over the default view, measured (light). P7c put
     * it in a centred dialog: the surface is 412 − 14 at either side wide, 16dp
     * of padding inside, and the rows keep the web's measures — a 28dp heading,
     * three 36dp rows, a 9dp hairline, a 28dp heading, five rows, the hairline,
     * the machines' 28dp heading, three rows — with a 16dp check slot, the
     * label 8dp after it; the date row's chevron ends 8dp inside; a machine's
     * count 6dp after its name, on its baseline.
     */
    @Test
    fun theMenuIsTheCentredDialogAndItsRowsKeepTheWebMeasures() {
        val choices = Choices()
        show(state(), choices)
        val dialog = tag("hapi-dialog")
        assertClose(14.dp, dialog.left, "the dialog keeps 14dp from the window's edge")
        assertClose(412.dp - 28.dp, dialog.width(), "…at either side")
        assertClose(dialog.left, 412.dp - dialog.right, "centred across the window")

        val menu = tag("session-view-menu")
        assertClose(dialog.left + 16.dp, menu.left, "the rows start inside the dialog's 16dp padding")
        assertClose(dialog.width() - 32.dp, menu.width(), "and take the rest of its width")
        // 28 + 3×36 + 9 + 28 + 5×36 + 9 + 28 + 3×36 = 498 of rows.
        assertClose(498.dp, menu.height(), "28 + 3×36 + 9 + 28 + 5×36 + 9 + 28 + 3×36")

        val heading = box("排序方式")
        assertClose(menu.left + 12.dp, heading.left, "the heading 12dp inside the rows")
        // A CJK glyph box at 12px is taller than its 16px line and centered on it, so the text's box is judged by its middle.
        assertClose(menu.top + 8.dp + 8.dp, (heading.top + heading.bottom) / 2, "a 16px line 8px under the rows' top")
        val lastMessage = tag("session-sort-last-message")
        assertClose(menu.top + 28.dp, lastMessage.top, "the first row right under the heading")
        assertClose(36.dp, lastMessage.height(), "rows are 36px tall")
        assertClose(menu.left, lastMessage.left, "a row starts at the rows' edge; the heading's text 12dp further")
        val created = tag("session-sort-created")
        assertClose(36.dp, created.top - lastMessage.top, "rows touch")
        val activeFirst = tag("session-active-first")
        assertClose(72.dp, activeFirst.top - lastMessage.top, "the third row")

        val show = box("显示")
        // 28 + 108 + 9 = 145 for the second heading; a 16px line 8px lower.
        assertClose(menu.top + 145.dp + 8.dp + 8.dp, (show.top + show.bottom) / 2, "the second heading after its rows and the hairline")
        assertClose(menu.top + 173.dp, tag("session-status-all").top, "its first row")
        assertClose(menu.top + 281.dp, tag("session-unread-only").top, "the fourth")
        val date = tag("session-date-filter")
        assertClose(menu.top + 317.dp, date.top, "the date row")
        assertClose(36.dp, date.height(), "36px like the others")
        val dateLabel = box("日期")
        assertClose(menu.left + 34.dp, dateLabel.left, "10px in, the 16px slot, 8px")
        assertClose(menu.left + 34.dp, (box("全部会话")).left, "every label lines up")

        // 173 + 5×36 + 9 + 28 = 390 for the first machine row.
        val all = tag("session-machine-all")
        assertClose(menu.top + 390.dp, all.top, "the machines' first row: the hairline, their heading, then the rows")
        val allLabel = box("全部")
        assertClose(menu.top + 390.dp + 8.dp, allLabel.top, "8px under the row's top, at the top of its two-line slot")
        assertClose(6.dp, box("(42)").left - allLabel.right, "the count 6px after the name")
        assertClose(36.dp, all.height(), "36px without a second line")

        // A machine's row, with Latin in it: the name, then its count on the same baseline.
        val mach = tag("session-machine-ref-machine")
        assertEquals(listOf("ref-mach", "(31)"), texts("session-machine-ref-machine"))
        assertClose(menu.top + 390.dp + 36.dp, mach.top, "the next machine under the first")
        val machLabel = box("ref-mach")
        assertClose(menu.left + 34.dp, machLabel.left, "lined up with every other label")
        val machCount = box("(31)")
        assertClose(6.dp, machCount.left - machLabel.right, "the count 6px after the name")
        // A 12/16 line starts 3px lower than a 14/20 one when the two share a baseline (the web's: 593 and 596).
        assertTrue(abs(3f - (machCount.top - machLabel.top).value) <= 1f, "the count sits on the name's baseline: was ${machCount.top - machLabel.top}")
        assertClose(16.dp, machCount.height(), "a 12/16 line")
        // The menu is still open: nothing differs from the default, so there is no reset row.
        compose.onNodeWithTag("session-view-reset").assertDoesNotExist()
        compose.onNodeWithText("恢复默认").assertDoesNotExist()
    }

    /**
     * A view that differs from its default: the chosen rows are checked where
     * the web's are, and a reset row follows the machines. Its choices act at
     * once, and the menu stays open for the next one.
     */
    @Test
    fun aCustomizedViewHasItsResetRowAndChoicesKeepTheMenuOpen() {
        val choices = Choices()
        show(state(sort = SessionListSort.Created), choices)
        compose.onNodeWithTag("session-sort-created").assertIsSelected()
        compose.onNodeWithTag("session-sort-last-message").assertIsNotSelected()
        // 390 + 3×36 + 9: the hairline, then the row.
        val menu = tag("session-view-menu")
        val reset = tag("session-view-reset")
        assertClose(menu.top + 507.dp, reset.top, "the reset row after the machines")
        assertClose(menu.left + 34.dp, box("恢复默认").left, "it keeps the check slot, empty, so it lines up")
        assertClose(498.dp + 45.dp, menu.height(), "…and the rows are 45px taller for it")

        compose.onNodeWithTag("session-unread-only").performClick()
        assertEquals(true, choices.unread)
        compose.onNodeWithTag("session-machine-ref-laptop").performClick()
        assertEquals("ref-laptop", choices.machine)
        compose.onNodeWithTag("session-status-active").performClick()
        assertEquals(SessionListStatus.Active, choices.status)
        compose.onNodeWithTag("session-active-first").performClick()
        assertEquals(false, choices.activeFirst)
        compose.onNodeWithTag("session-sort-last-message").performClick()
        assertEquals(SessionListSort.LastMessage, choices.sort)
        compose.onNodeWithTag("session-date-filter").performClick()
        compose.onNodeWithTag("session-view-reset").performClick()
        assertEquals(1, choices.resets)
        // The menu is the caller's to close, and it stayed.
        compose.onNodeWithTag("session-view-menu").assertIsDisplayed()
    }

    /**
     * The header's button is where the web's is — at 60,6, 36px square — and
     * the default view leaves it unmarked (web `customized` false).
     */
    @Test
    fun theHeaderLeavesTheDefaultViewUnmarked() {
        show(state(), Choices(), customized = false)
        val button = tag("home-filter-button")
        assertClose(60.dp, button.left, "the sort-and-filter button: 16px of margin, the 40px search, a 4px gap")
        assertClose(6.dp, button.top, "centered in the 48px header row")
        assertClose(36.dp, button.width(), "36px square")
        assertClose(36.dp, button.height(), "36px square")
        compose.onNodeWithTag("hapi-header-dot").assertDoesNotExist()
    }

    /**
     * The marker of a view that differs from its default: a 6px dot of the
     * link color 4px in from the button's top-right corner — the web's is at
     * 86,10 under a button at 60,6.
     */
    @Test
    fun theHeaderMarksACustomizedViewAsTheWebDoes() {
        show(state(sort = SessionListSort.Created), Choices())
        val dot = tag("hapi-header-dot")
        assertClose(86.dp, dot.left, "4px in from the button's right edge (96)")
        assertClose(10.dp, dot.top, "4px under the button's top (6)")
        assertClose(6.dp, dot.width(), "6px")
        assertClose(6.dp, dot.height(), "6px")
    }

    @Test fun menuDefaultLight() = specimen("view-menu-default", SpecimenTheme.Light, state(), customized = false)
    @Test fun menuDefaultDark() = specimen("view-menu-default", SpecimenTheme.Dark, state(), customized = false)
    @Test fun menuDefaultOled() = specimen("view-menu-default", SpecimenTheme.Oled, state(), customized = false)
    @Test fun menuCustomizedLight() = specimen("view-menu-customized", SpecimenTheme.Light, state(sort = SessionListSort.Created), customized = true)
    @Test fun menuCustomizedDark() = specimen("view-menu-customized", SpecimenTheme.Dark, state(sort = SessionListSort.Created), customized = true)
    @Test fun menuCustomizedOled() = specimen("view-menu-customized", SpecimenTheme.Oled, state(sort = SessionListSort.Created), customized = true)

    /**
     * The date row opens the web's date range picker over the menu. A day
     * picked is the start — the list is told that whatever range it had is
     * gone — and the picker stays for the end; the end sets the range and
     * closes the picker. The menu is under it the whole time and after.
     */
    @Test
    fun theDateRowOpensThePickerOverTheMenuAndTwoDaysSetTheRange() {
        val choices = Choices()
        show(state(), choices)
        compose.onNodeWithTag("session-date-filter").performClick()
        compose.onNodeWithTag("hapi-date-picker").assertIsDisplayed()
        compose.onNodeWithTag("session-view-menu").assertIsDisplayed()
        compose.onNodeWithTag("date-picker-day-${today - 6}").performClick()
        assertEquals(1, choices.clears, "a start on its own means there is no range")
        compose.onNodeWithTag("hapi-date-picker").assertIsDisplayed()
        compose.onNodeWithTag("date-picker-day-$today").performClick()
        assertEquals(today - 6L to today, choices.range)
        compose.onNodeWithTag("hapi-date-picker").assertDoesNotExist()
        compose.onNodeWithTag("session-view-menu").assertIsDisplayed()
    }

    /** The picker's Clear empties the range, takes its own button away (there is no start to clear) and stays open. */
    @Test
    fun thePickersClearEmptiesTheRangeAndStays() {
        val choices = Choices()
        show(state(dateRange = SessionDateRange(today - 6, today)), choices)
        compose.onNodeWithTag("session-date-filter").performClick()
        compose.onNodeWithTag("date-picker-clear").assertIsDisplayed().performClick()
        assertEquals(1, choices.clears)
        compose.onNodeWithTag("date-picker-clear").assertDoesNotExist()
        compose.onNodeWithTag("hapi-date-picker").assertIsDisplayed()
    }

    /** With a range in effect, a day picked is the start of a new one: the old range goes, the picker waits for the end. */
    @Test
    fun aDayPickedOverASetRangeStartsANewOne() {
        val choices = Choices()
        show(state(dateRange = SessionDateRange(today - 20, today - 12)), choices)
        compose.onNodeWithTag("session-date-filter").performClick()
        assertEquals("2026-11-10 – 2026-11-18", compose.onNodeWithTag("date-picker-hint").fetchSemanticsNode().config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text)
        compose.onNodeWithTag("date-picker-day-${today - 3}").performClick()
        assertEquals(1, choices.clears)
        compose.onNodeWithTag("hapi-date-picker").assertIsDisplayed()
    }

    @Test fun pickerEmptyLight() = pickerSpecimen("view-menu-date-picker", SpecimenTheme.Light, state())
    @Test fun pickerEmptyDark() = pickerSpecimen("view-menu-date-picker", SpecimenTheme.Dark, state())
    @Test fun pickerEmptyOled() = pickerSpecimen("view-menu-date-picker", SpecimenTheme.Oled, state())
    @Test fun pickerRangeLight() = pickerSpecimen("view-menu-date-picker-range", SpecimenTheme.Light, state(dateRange = SessionDateRange(today - 6, today)))

    private fun pickerSpecimen(name: String, theme: SpecimenTheme, state: SessionListUiState) {
        show(state, Choices(), theme)
        compose.onNodeWithTag("session-date-filter").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("hapi-date-picker").assertIsDisplayed()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    /**
     * The hub menu is this client's own (the web's header has no gear): it
     * borrows the view menu's box — a heading, the hubs each with a check,
     * "pair another", a hairline, settings and a sign-out in red — so it does
     * not look foreign next to the one beside it.
     */
    @Test
    fun hubMenuLight() {
        show(state(), Choices(), menuOpen = false)
        compose.onNodeWithTag("home-hub-button").performClick()
        compose.waitForIdle()
        // P7c: the hub switch is a centred dialog too, its rows named by the tag.
        compose.onNodeWithTag("home-hub-menu").assertIsDisplayed()
        compose.onNodeWithText("退出登录").assertIsDisplayed()
        captureScreenRoboImage("build/outputs/roborazzi/specimens/hub-menu-light.png")
    }

    private fun specimen(name: String, theme: SpecimenTheme, state: SessionListUiState, customized: Boolean) {
        show(state, Choices(), theme, customized = customized)
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(
        state: SessionListUiState,
        choices: Choices,
        theme: SpecimenTheme = SpecimenTheme.Light,
        customized: Boolean = state.isCustomized,
        menuOpen: Boolean = true,
    ) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Column(Modifier.fillMaxSize()) {
                        Header(state, customized, choices, menuOpen)
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    /** The header with the menu open under its button, as `HomeScreen` has it; no machine line (the web shows a chip row instead with several machines). */
    @Composable
    private fun Header(state: SessionListUiState, customized: Boolean, choices: Choices, menuOpen: Boolean) {
        HomeTopBar(
            activeHubUrl = "https://hub.example",
            pairedHubs = listOf("https://hub.example", "https://backup.example:8443"),
            hasActiveFilters = customized,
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
            machine = null,
            viewMenuOpen = menuOpen,
            viewMenu = {
                SessionViewMenu(
                    state = state,
                    onSelectSort = { choices.sort = it },
                    onSetActiveFirst = { choices.activeFirst = it },
                    onSelectStatus = { choices.status = it },
                    onSetUnreadOnly = { choices.unread = it },
                    onSelectMachine = { choices.machine = it },
                    onDateRangeChange = { start, end -> choices.range = start to end },
                    onClearDates = { choices.clears++ },
                    onDismissRequest = { choices.dismissed++ },
                    onReset = { choices.resets++ },
                    todayEpochDay = today,
                )
            },
        )
    }

    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.width(): Dp = right - left
    private fun DpRect.height(): Dp = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    /** The node's own box; the nodes of the menu are placed from its window's corner, which is the menu's. */
    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun box(text: String): DpRect = compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().rect()

    /** The texts a row shows, in order (a machine row's name, then its count). */
    private fun texts(tag: String): List<String> =
        compose.onNodeWithTag(tag).fetchSemanticsNode().config.getOrNull(SemanticsProperties.Text)?.map { it.text } ?: emptyList()

    private fun text(tag: String): String? = texts(tag).firstOrNull()
}
