package app.hapi.companion.feature.sessions

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.home.headerMachineLine
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import androidx.test.core.app.ApplicationProvider
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6n's list chrome, against the web's own anchors:
 *
 * - the machine chips and the single machine's summary row
 *   (`SessionList.tsx:2449-2478,3769-3777`, `MachineFilterBar.tsx:97-186`) —
 *   from 768dp of list width, the "All" chip counting every session and each
 *   chip its own; one machine gets a read-only row instead;
 * - the sort & filter menu's "Active now" row
 *   (`SessionListViewMenu.tsx:104-129,311-318`), right under "Unread only";
 * - the rowless directory header that work floating away leaves behind
 *   (`SessionList.tsx:2754-2760,3011-3055`) — name, menu, copy path, new
 *   session, and no fold of its own;
 * - the empty state's hint, which no longer sends anyone to a CLI.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
// A 1000dp window: the chips only exist from 768dp of list width, and a
// narrower Robolectric window would lay them out off-screen.
@Config(sdk = [35], qualifiers = "w1000dp-h1400dp-xxhdpi")
class SessionListP6nChromeTest {
    @get:Rule val compose = createComposeRule()

    private fun machine(
        id: String,
        label: String,
        count: Int,
        health: MachineHealthUi.Presentation? = null,
    ) = MachineFilterUi(id = id, label = label, sessionCount = count, health = health)

    private fun state(
        filters: List<MachineFilterUi> = listOf(machine("m1", "Devbox", 2), machine("m2", "Laptop", 1)),
        active: String? = null,
        summary: MachineFilterUi? = null,
        showActiveOnly: Boolean = false,
        order: SessionListOrder = SessionListOrder(activeFirst = true),
    ) = SessionListUiState(
        rows = emptyList(),
        machineFilters = filters,
        activeMachineFilter = active,
        machineSummary = summary,
        isRefreshing = false,
        hasLoaded = true,
        isOffline = false,
        showActiveOnly = showActiveOnly,
        order = order,
    )

    private fun mountStrip(widthDp: Int, state: SessionListUiState, onSelect: (String?) -> Unit) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.width(widthDp.dp)) {
                    MachineStrip(state = state, onSelectMachine = onSelect)
                }
            }
        }
        compose.waitForIdle()
    }

    // ---------------------------------------------------------- chips --

    @Test
    fun `machine chips need 768dp and a phone keeps the menu`() {
        assertEquals(MachineStrip.CHIPS, machineStripFor(768, state()))
        assertEquals(MachineStrip.NONE, machineStripFor(767, state()), "a phone keeps the pick in the menu")

        // A lone machine gets its summary row instead of chips.
        val sole = state(filters = listOf(machine("m1", "Devbox", 2)), summary = machine("m1", "Devbox", 2))
        assertEquals(MachineStrip.SUMMARY, machineStripFor(768, sole))
        assertEquals(MachineStrip.NONE, machineStripFor(767, sole))
        // No machine at all: neither.
        assertEquals(MachineStrip.NONE, machineStripFor(768, state(filters = emptyList(), summary = null)))
    }

    @Test
    fun `chips list All and every machine with the sessions each holds`() {
        val picked = mutableListOf<String?>()
        mountStrip(800, state(), onSelect = { picked += it })

        compose.onNodeWithTag("machine-filter-bar").assertIsDisplayed()
        assertEquals(listOf("All", "(3)"), texts("machine-chip-all"))
        assertEquals(listOf("Devbox", "(2)"), texts("machine-chip-m1"))
        assertEquals(listOf("Laptop", "(1)"), texts("machine-chip-m2"))

        compose.onNodeWithTag("machine-chip-m2").performClick()
        assertEquals(listOf<String?>("m2"), picked)
    }

    @Test
    fun `the chosen chip is the selected one and All is the default`() {
        val picked = mutableListOf<String?>()
        mountStrip(800, state(active = "m2"), onSelect = { picked += it })

        compose.onNodeWithTag("machine-chip-m2").assertIsSelected()
        compose.onNodeWithTag("machine-chip-m1").assertIsNotSelected()
        compose.onNodeWithTag("machine-chip-all").assertIsNotSelected()

        compose.onNodeWithTag("machine-chip-all").performClick()
        assertEquals(listOf<String?>(null), picked, "All is the absent filter")
    }

    @Test
    fun `a phone width draws no chips at all`() {
        mountStrip(412, state(), onSelect = {})
        compose.onNodeWithTag("machine-filter-bar").assertDoesNotExist()
        compose.onNodeWithTag("machine-chip-all").assertDoesNotExist()
        compose.onNodeWithTag("machine-summary").assertDoesNotExist()
    }

    @Test
    fun `the header names the machine until the list does`() {
        // Phone: the header carries the pick, or the only machine.
        assertEquals("Laptop" to 1, headerMachineLine(412, state(active = "m2")))
        assertEquals(
            "Devbox" to 2,
            headerMachineLine(412, state(filters = listOf(machine("m1", "Devbox", 2)), summary = machine("m1", "Devbox", 2))),
        )
        assertEquals(
            "Devbox" to 0,
            headerMachineLine(412, state(filters = emptyList(), summary = machine("m1", "Devbox", 0))),
            "a machine with no sessions yet still says so",
        )
        // Several machines and no pick: naming one would be a guess.
        assertNull(headerMachineLine(412, state()))
        assertNull(headerMachineLine(412, state(filters = emptyList(), summary = null)))
        // From 768dp the chips (or the summary row) say it: the header does not repeat it.
        assertNull(headerMachineLine(800, state(active = "m2")))
        assertNull(headerMachineLine(800, state(filters = emptyList(), summary = machine("m1", "Devbox", 0))))
    }

    // ------------------------------------------------- single machine --

    @Test
    fun `a lone machine reads its name count and health inline and takes no tap`() {
        val health = MachineHealthUi.Presentation(
            label = "CPU 12% · Mem 45%",
            tone = MachineHealthUi.Tone.OK,
            status = MachineHealthUi.Status.HEALTHY,
            disk = MachineHealthUi.Disk(
                usedBytes = 162.0 * GIB,
                totalBytes = 512.0 * GIB,
                availableBytes = 350.0 * GIB,
                percent = 32,
                tone = MachineHealthUi.Tone.OK,
            ),
        )
        mountStrip(800, state(filters = listOf(machine("m1", "Devbox", 4)), summary = machine("m1", "Devbox", 4, health)), onSelect = {})

        // P7b put the row under a tooltip anchor (the web's `HoverTooltip`), and
        // Material's anchor merges what it wraps: the line's own texts, and the
        // row's tag, live in the unmerged tree now.
        compose.onNodeWithTag("machine-summary", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("Devbox", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("(4)", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("CPU 12% · Mem 45% · Disk 162 GB / 512 GB", useUnmergedTree = true).assertIsDisplayed()

        // Nothing to choose: the row is a read-out, not a control. The
        // tooltip's long press is there — that is what B asked for — but no tap.
        val row = compose.onNodeWithTag("machine-summary", useUnmergedTree = true).fetchSemanticsNode()
        assertFalse(row.config.contains(SemanticsActions.OnClick), "no tap target")
        assertNull(row.config.getOrNull(SemanticsProperties.Selected))
        compose.onNodeWithTag("machine-filter-bar").assertDoesNotExist()
    }

    @Test
    fun `a lone machine with no sessions yet still shows its health`() {
        // The hub lists the machine and no sessions: count 0, health still said.
        val health = MachineHealthUi.Presentation(label = "CPU 3%", tone = MachineHealthUi.Tone.OK, status = MachineHealthUi.Status.HEALTHY)
        mountStrip(800, state(filters = emptyList(), summary = machine("m1", "Devbox", 0, health)), onSelect = {})

        // Under the tooltip anchor, so unmerged (P7b).
        compose.onNodeWithText("Devbox", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("(0)", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("CPU 3%", useUnmergedTree = true).assertIsDisplayed()
    }

    // ---------------------------------------------------- active now --

    @Test
    fun `the menu offers Active now right under Unread only`() {
        var active: Boolean? = null
        mountMenu(state(), onSetActiveOnly = { active = it })

        val unread = compose.onNodeWithTag("session-unread-only").fetchSemanticsNode().positionInRoot.y
        val activeRow = compose.onNodeWithTag("session-active-only").assertIsDisplayed().fetchSemanticsNode()
        val date = compose.onNodeWithTag("session-date-filter").fetchSemanticsNode().positionInRoot.y
        assertTrue(activeRow.positionInRoot.y > unread, "under the unread row")
        assertTrue(activeRow.positionInRoot.y < date, "and above the date row")
        compose.onNodeWithText("Active now").assertIsDisplayed()

        compose.onNodeWithTag("session-active-only").performClick()
        assertEquals(true, active)
    }

    @Test
    fun `the Active now row is checked while the lens is on`() {
        mountMenu(state(showActiveOnly = true), onSetActiveOnly = {})
        compose.onNodeWithTag("session-active-only").assertIsSelected()
        // A view that differs from its default offers its reset row.
        compose.onNodeWithTag("session-view-reset").assertIsDisplayed()
    }

    private fun mountMenu(state: SessionListUiState, onSetActiveOnly: (Boolean) -> Unit) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.width(412.dp)) {
                    Column {
                        SessionViewMenu(
                            state = state,
                            onSelectSort = {},
                            onSetActiveFirst = {},
                            onSelectStatus = {},
                            onSetUnreadOnly = {},
                            onSelectMachine = {},
                            onDateRangeChange = { _, _ -> },
                            onClearDates = {},
                            onDismissRequest = {},
                            onReset = {},
                            todayEpochDay = 20_000L,
                            onSetActiveOnly = onSetActiveOnly,
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------- action-only --

    private fun row(id: String) = SessionRowUi(
        summary = SessionSummary(
            id = id,
            active = false,
            updatedAt = 0,
            metadata = SessionSummaryMetadata(name = id, path = "/repo/alpha"),
        ),
        title = id,
        projectLabel = null,
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
    )

    private fun actionOnly(key: String, title: String) = SessionSectionUi(
        kind = SessionSectionKind.ACTION_ONLY,
        rows = emptyList(),
        title = title,
        displayName = title,
        key = key,
    )

    @Test
    fun `a rowless directory header names the group and keeps its three actions`() {
        val toggles = mutableListOf<String>()
        val copies = mutableListOf<String>()
        val created = mutableListOf<Pair<String?, String>>()
        val menus = mutableListOf<Triple<String, String, String>>()
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.width(412.dp)) {
                    SessionRows(
                        sections = listOf(actionOnly("m1::/repo/alpha", "repo/alpha")),
                        onOpen = { _, _ -> },
                        onLongPress = { _, _ -> },
                        onToggleGroup = { toggles += it },
                        onGroupLongPress = { key, title, directory, _ -> menus += Triple(key, title, directory) },
                        onCopyGroupPath = { copies += it },
                        onNewSessionInGroup = { machineId, directory -> created += machineId to directory },
                    )
                }
            }
        }
        compose.waitForIdle()

        // The name, and no count: there are no rows under it.
        compose.onNodeWithText("repo/alpha").assertIsDisplayed()
        compose.onNodeWithText("(0)").assertDoesNotExist()
        // No chevron, so a tap on the name folds nothing.
        compose.onNodeWithText("repo/alpha").performClick()
        assertTrue(toggles.isEmpty())

        compose.onNodeWithTag("action-only-m1::/repo/alpha-more").performClick()
        assertEquals(listOf(Triple("m1::/repo/alpha", "repo/alpha", "/repo/alpha")), menus)
        compose.onNodeWithTag("action-only-m1::/repo/alpha-copy").performClick()
        assertEquals(listOf("/repo/alpha"), copies)
        compose.onNodeWithTag("action-only-m1::/repo/alpha-new").performClick()
        assertEquals(listOf<Pair<String?, String>>("m1" to "/repo/alpha"), created)
    }

    @Test
    fun `the header of a directory with rows keeps its chevron and count`() {
        val toggles = mutableListOf<String>()
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.width(412.dp)) {
                    SessionRows(
                        sections = listOf(
                            SessionSectionUi(
                                kind = SessionSectionKind.DIRECTORY,
                                rows = listOf(row("a1")),
                                title = "repo/alpha",
                                displayName = "repo/alpha",
                                key = "m1::/repo/alpha",
                            ),
                        ),
                        onOpen = { _, _ -> },
                        onLongPress = { _, _ -> },
                        onToggleGroup = { toggles += it },
                        onGroupLongPress = { _, _, _, _ -> },
                        onCopyGroupPath = {},
                        onNewSessionInGroup = { _, _ -> },
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("(1)").assertIsDisplayed()
        compose.onNodeWithTag("directory-header-m1::/repo/alpha").performClick()
        assertEquals(listOf("m1::/repo/alpha"), toggles)
        // The rowless header's affordances are not on a group that has rows.
        compose.onNodeWithTag("action-only-m1::/repo/alpha-more").assertDoesNotExist()
    }

    // ----------------------------------------------------- empty words --

    @Test
    fun `the empty state sends the operator to a directory, not to a CLI`() {
        val words = hint()
        assertEquals("Start a session in any folder under your workspace, or browse the directories first.", words)
        assertFalse(words.contains("CLI"))
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN")
    fun `the empty state speaks Chinese without naming a CLI`() {
        assertEquals("在工作区任意目录开始一个会话，或先浏览目录。", hint())
    }

    @Test
    @Config(sdk = [35], qualifiers = "ja")
    fun `the empty state speaks Japanese without naming a CLI`() {
        val words = hint()
        assertTrue(words.contains("ワークスペース"), words)
        assertFalse(words.contains("CLI"), words)
    }

    @Test
    @Config(sdk = [35], qualifiers = "ru")
    fun `the empty state speaks Russian without naming a CLI`() {
        val words = hint()
        assertTrue(words.contains("рабочего пространства"), words)
        assertFalse(words.contains("CLI"), words)
    }

    private fun hint(): String =
        ApplicationProvider.getApplicationContext<Context>().getString(app.hapi.companion.R.string.sessions_empty_hint)

    /** The texts a node shows, in order (the chip's name, then its count). */
    private fun texts(tag: String): List<String> =
        compose.onNodeWithTag(tag)
            .fetchSemanticsNode()
            .config
            .getOrNull(SemanticsProperties.Text)
            ?.map { it.text }
            ?: emptyList()

    private companion object {
        const val GIB = 1024.0 * 1024.0 * 1024.0
    }
}
