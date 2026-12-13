package app.hapi.companion.feature.settings

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.isSelectable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6g — the width a [SettingsChoiceGroup] is given decides how many cells a row
 * holds, as the web's `grid-cols-2 sm:grid-cols-4` does: two on a phone, four
 * once the settings column is 640px wide. Whatever the count, the cells keep
 * the options' order, share a row equally, a short last row keeps the width of
 * the full ones without growing a target nobody can pick, one cell is chosen
 * at a time, and the group still reads as one named collection of every option
 * — numbered in reading order, so the count TalkBack announces survives the
 * width that re-chunks the cells.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SettingsChoiceGroupWidthTest {
    @get:Rule val compose = createComposeRule()

    // ------------------------------------------------------------- the count --

    @Test
    fun `a four-column group is two cells on a phone and four on a wide column`() {
        assertEquals(2, settingsChoiceColumns(columns = 4, availableWidth = 360.dp), "a phone's column")
        assertEquals(2, settingsChoiceColumns(columns = 4, availableWidth = 639.dp), "one px short of the breakpoint")
        assertEquals(4, settingsChoiceColumns(columns = 4, availableWidth = 640.dp), "the web's `sm`")
        assertEquals(4, settingsChoiceColumns(columns = 4, availableWidth = 900.dp), "a tablet's column")
    }

    @Test
    fun `every other count is what the web states`() {
        listOf(2, 3, 5, 6).forEach { columns ->
            assertEquals(columns, settingsChoiceColumns(columns, 360.dp), "narrow, ${columns} columns")
            assertEquals(columns, settingsChoiceColumns(columns, 900.dp), "wide, ${columns} columns")
        }
    }

    // ---------------------------------------------------------------- layout --

    private val options = listOf("A", "B", "C", "D", "E")

    private fun mount(selected: MutableState<String>, picked: MutableList<String> = mutableListOf(), width: Int? = null) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val grid: @Composable () -> Unit = {
                    Column {
                        SettingsChoiceGroup(
                            label = "Color theme",
                            options = options.map { SettingsChoice(value = it, label = it) },
                            selected = selected.value,
                            onSelect = { picked += it; selected.value = it },
                            columns = 4,
                        )
                    }
                }
                // A phone's page column leaves the grid 412 - 24 = 388px; a wide
                // page caps its content at 720, which leaves the grid 696.
                if (width == null) grid() else Box(Modifier.width(width.dp)) { grid() }
            }
        }
    }

    /** Every cell's box in the root, in reading order. */
    private fun cellRects(): List<DpRect> = compose.onAllNodes(isSelectable()).fetchSemanticsNodes().map { node ->
        with(compose.density) {
            DpRect(node.boundsInRoot.left.toDp(), node.boundsInRoot.top.toDp(), node.boundsInRoot.right.toDp(), node.boundsInRoot.bottom.toDp())
        }
    }

    /** The cells' labels in reading order — the order the options came in. */
    private fun cellTexts(): List<String> = compose.onAllNodes(isSelectable()).fetchSemanticsNodes().map { node ->
        node.config[SemanticsProperties.Text].joinToString("") { it.text }
    }

    /** How many cells sit on each row, top to bottom. */
    private fun rows(): List<Int> = cellRects()
        .map { (it.top.value * 2).toInt() }
        .groupingBy { it }
        .eachCount()
        .toList()
        .sortedBy { it.first }
        .map { it.second }

    @Test
    fun `a phone's four-column group draws two cells to a row and keeps the order`() {
        mount(mutableStateOf("A"))

        assertEquals(listOf(2, 2, 1), rows(), "two to a row on a 412px phone")
        assertEquals(options, cellTexts(), "the options' order")
        compose.onAllNodes(isSelectable()).assertCountEquals(5)
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h915dp-xxhdpi")
    fun `a wide column draws four cells to a row and keeps the order`() {
        mount(mutableStateOf("A"), width = 720)

        assertEquals(listOf(4, 1), rows(), "four to a row once the column is wide")
        assertEquals(options, cellTexts(), "the options' order")
        compose.onAllNodes(isSelectable()).assertCountEquals(5)
    }

    @Test
    fun `a phone's cells in a row are equally wide`() {
        mount(mutableStateOf("A"))
        val rects = cellRects()
        val first = (rects[0].right - rects[0].left).value
        val second = (rects[1].right - rects[1].left).value
        assertEquals(190f, first, 0.5f, "(388 - 8) / 2")
        assertEquals(first, second, 0.5f, "the two columns are one width")
        assertEquals(rects[0].left.value, rects[2].left.value, 0.5f, "the next row starts in the same column")
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h915dp-xxhdpi")
    fun `a wide row is four equal cells and a short last row keeps their width`() {
        mount(mutableStateOf("A"), width = 720)
        val rects = cellRects()
        val width = (rects[0].right - rects[0].left).value
        assertEquals(168f, width, 0.5f, "(696 - 3 * 8) / 4")
        listOf(1, 2, 3).forEach { column ->
            assertEquals(width, (rects[column].right - rects[column].left).value, 0.5f, "column ${column + 1}")
        }
        // The fifth option starts a second row in the first column, and is as
        // wide as the cells above it — an empty place does not stretch it.
        assertEquals(rects[0].left.value, rects[4].left.value, 0.5f, "the last row keeps the first column")
        assertEquals(width, (rects[4].right - rects[4].left).value, 0.5f, "the lone cell keeps the column's width")
        assertTrue(rects[4].top.value > rects[3].top.value, "and sits under the first row")
    }

    // -------------------------------------------------------------- semantics --

    private fun group() = compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.SelectableGroup, Unit))

    /** The group is one named collection of every option, its cells numbered in reading order. */
    private fun assertCollection(label: String) {
        group()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf(label)))
            .assert(
                SemanticsMatcher("one collection of ${options.size}, whatever the width") { node ->
                    val info = node.config[SemanticsProperties.CollectionInfo]
                    info.rowCount == 1 && info.columnCount == options.size
                },
            )
        options.indices.forEach { index ->
            compose.onAllNodes(isSelectable())[index]
                .assert(
                    SemanticsMatcher("cell number ${index + 1} of ${options.size}") { node ->
                        val info = node.config[SemanticsProperties.CollectionItemInfo]
                        info.rowIndex == 0 && info.columnIndex == index &&
                            info.rowSpan == 1 && info.columnSpan == 1
                    },
                )
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
                // Arrow-key focus search only lands on something that can take
                // the keyboard's focus: every cell keeps that, and the empty
                // places of a short last row never gain one.
                .assert(SemanticsMatcher.keyIsDefined(SemanticsActions.RequestFocus))
        }
    }

    @Test
    fun `the collection a phone reads is every option in reading order`() {
        mount(mutableStateOf("C"))
        assertCollection("Color theme")
        compose.onAllNodes(isSelectable())[2].assertIsSelected()
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h915dp-xxhdpi")
    fun `the collection a wide column reads is every option in reading order`() {
        mount(mutableStateOf("C"), width = 720)
        assertCollection("Color theme")
        compose.onAllNodes(isSelectable())[2].assertIsSelected()
    }

    // -------------------------------------------------------------- selection --

    /** Picking one cell moves the one chosen, and no other. */
    private fun assertSingleSelectionMoves() {
        compose.onAllNodes(isSelectable())[4].performClick()
        compose.onAllNodes(isSelectable())[4].assertIsSelected()
        (0..3).forEach { index -> compose.onAllNodes(isSelectable())[index].assertIsNotSelected() }
        compose.onAllNodes(isSelectable()).assertCountEquals(options.size)
    }

    @Test
    fun `a tap on a phone moves the one choice`() {
        val selected = mutableStateOf("A")
        val picked = mutableListOf<String>()
        mount(selected, picked)
        assertSingleSelectionMoves()
        compose.runOnIdle {
            assertEquals(listOf("E"), picked)
            assertEquals("E", selected.value)
        }
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h915dp-xxhdpi")
    fun `a tap on a wide column moves the one choice`() {
        val selected = mutableStateOf("A")
        val picked = mutableListOf<String>()
        mount(selected, picked, width = 720)
        assertSingleSelectionMoves()
        compose.runOnIdle {
            assertEquals(listOf("E"), picked)
            assertEquals("E", selected.value)
        }
    }
}
