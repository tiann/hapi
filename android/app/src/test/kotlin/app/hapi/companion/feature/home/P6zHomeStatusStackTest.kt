package app.hapi.companion.feature.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.ComposeContentTestRule
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.StatusStackMode
import app.hapi.data.sse.ConnectionFailure
import app.hapi.data.sse.DisconnectReason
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
 * P6z A — the status column has two places to sit, and the reader picks.
 *
 * Settings → Display writes [StatusStackMode]; Home draws it. What is pinned
 * here is the layout itself ([HomeStatusStack]), with plain strips standing in
 * for the four connection notices and the runner-skew card:
 *
 * - **inline** — the column is a block of the page, so the list starts below it
 *   and nothing is covered;
 * - **float** — the column sits *over* the page, so the list keeps its whole
 *   height (the price: its first rows are under the strip), and the blocks
 *   still stack, so two strips cannot cover each other;
 * - **the overlay takes no touch** — a finger on a strip still reaches the list
 *   underneath it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class P6zHomeStatusStackTest {

    @get:Rule
    val compose = createComposeRule()

    /** What a strip is here: a 24dp opaque block, tagged, with no pointer input of its own. */
    @Composable
    private fun Strip(tag: String) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(24.dp)
                .background(MaterialTheme.colorScheme.surfaceVariant)
                .testTag(tag),
        )
    }

    private fun mount(
        rule: ComposeContentTestRule,
        mode: MutableState<StatusStackMode>,
        stripes: List<String> = listOf("strip-1"),
        onListTap: () -> Unit = {},
    ) {
        rule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeStatusStack(
                    mode = mode.value,
                    modifier = Modifier.fillMaxSize().testTag("stack-root"),
                    slots = { stripes.forEach { Strip(it) } },
                    content = {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .background(MaterialTheme.colorScheme.background)
                                .testTag("list")
                                .clickable(onClick = onListTap),
                        )
                    },
                )
            }
        }
        rule.waitForIdle()
    }

    private fun bounds(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).getUnclippedBoundsInRoot()

    @Test
    fun `in place, the list starts below the strips and nothing is covered`() {
        mount(compose, mutableStateOf(StatusStackMode.INLINE))
        val root = bounds("stack-root")
        val column = bounds("home-status-column")
        val list = bounds("list")

        // The column is the first block of the page: it starts where the page
        // starts and the list begins where the column ends.
        assertEquals(root.top.value, column.top.value, 0.5f)
        assertEquals(24f, column.let { it.bottom - it.top }.value, 0.5f, "the strip's own height is the band's")
        assertEquals(column.bottom.value, list.top.value, 0.5f, "no overlap: the list starts under the strip")
        assertEquals(root.bottom.value, list.bottom.value, 0.5f, "and still reaches the bottom")
        // The strip sits inside the band, not over the list.
        val strip = bounds("strip-1")
        assertTrue(strip.bottom.value <= list.top.value + 0.5f, "the strip ends where the list starts: $strip / $list")
    }

    @Test
    fun `floating, the list keeps its full height and the strip sits over it`() {
        mount(compose, mutableStateOf(StatusStackMode.FLOAT))
        val root = bounds("stack-root")
        val column = bounds("home-status-column")
        val list = bounds("list")

        // The page is not pushed down: the list starts at the very top and
        // reaches the very bottom — it is the strip that moved, over it.
        assertEquals(root.top.value, list.top.value, 0.5f, "the page keeps its top")
        assertEquals(root.bottom.value, list.bottom.value, 0.5f, "and its bottom")
        assertEquals(root.let { it.bottom - it.top }.value, list.let { it.bottom - it.top }.value, 0.5f, "the whole height, not the height minus the strips")
        assertEquals(root.top.value, column.top.value, 0.5f)
        assertEquals(24f, column.let { it.bottom - it.top }.value, 0.5f)
        // The overlap is the point of this mode: the strip is drawn over the list.
        assertTrue(column.bottom.value > list.top.value, "the strip covers the list's first rows: $column")
        assertTrue(column.bottom.value <= list.bottom.value, "and nothing else: $column / $list")
    }

    @Test
    fun `floating, the blocks still stack so they cannot cover each other`() {
        mount(compose, mutableStateOf(StatusStackMode.FLOAT), stripes = listOf("strip-1", "strip-2"))
        val first = bounds("strip-1")
        val second = bounds("strip-2")
        assertEquals(48f, bounds("home-status-column").let { it.bottom - it.top }.value, 0.5f, "two strips, one column")
        assertTrue(first.bottom.value <= second.top.value + 0.5f, "the second strip starts under the first: $first / $second")
    }

    @Test
    fun `floating, a strip does not eat the list's touch`() {
        var listTaps = 0
        mount(compose, mutableStateOf(StatusStackMode.FLOAT), onListTap = { listTaps++ })
        // A tap in the strip's own band — where the floating column is drawn over
        // the list — still reaches the list: the overlay has no pointer input.
        compose.onNodeWithTag("list", useUnmergedTree = true).performTouchInput {
            click(Offset(width / 2f, 4f))
        }
        compose.waitForIdle()
        assertEquals(1, listTaps, "the row under the floating strip is still a row a finger reaches")
    }

    @Test
    fun `in place, the same tap reaches the list as well`() {
        var listTaps = 0
        mount(compose, mutableStateOf(StatusStackMode.INLINE), onListTap = { listTaps++ })
        // The list is below the strip in this mode: a tap at the list's own top
        // edge is its first row, and it is not covered by anything.
        compose.onNodeWithTag("list", useUnmergedTree = true).performTouchInput {
            click(Offset(width / 2f, 4f))
        }
        compose.waitForIdle()
        assertEquals(1, listTaps)
    }

    @Test
    fun `an empty floating column draws nothing over the page`() {
        mount(compose, mutableStateOf(StatusStackMode.FLOAT), stripes = emptyList())
        // No strip up: the column measures nothing, so there is no lid over the
        // page and the page is exactly what it was.
        assertEquals(0f, bounds("home-status-column").let { it.bottom - it.top }.value, 0.5f)
        assertEquals(bounds("stack-root").let { it.bottom - it.top }.value, bounds("list").let { it.bottom - it.top }.value, 0.5f)
    }

    @Test
    fun `the four real connection banners are the column's blocks in both modes`() {
        // Not strips this time: the app's own four notices (offline, reconnecting,
        // auth refresh, syncing), each a block of the one column. The band is the
        // same in both modes; only what the page does with it changes.
        val mode = mutableStateOf(StatusStackMode.INLINE)
        val failure = ConnectionFailure(DisconnectReason.TransportError, 502)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeStatusStack(
                    mode = mode.value,
                    modifier = Modifier.fillMaxSize().testTag("stack-root"),
                    slots = {
                        OfflineBanner()
                        ReconnectingBanner(GlobalConnectionNotice.Reconnecting(failure))
                        AuthRefreshBanner(GlobalConnectionNotice.AuthRefresh(failure))
                        SyncingBanner()
                    },
                    content = {
                        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).testTag("list"))
                    },
                )
            }
        }
        compose.waitForIdle()
        val inlineBand = bounds("home-status-column").let { it.bottom - it.top }.value
        assertTrue(inlineBand > 0f, "the four banners take a band: $inlineBand")
        assertEquals(bounds("home-status-column").bottom.value, bounds("list").top.value, 0.5f)

        mode.value = StatusStackMode.FLOAT
        compose.waitForIdle()
        assertEquals(inlineBand, bounds("home-status-column").let { it.bottom - it.top }.value, 0.5f)
        assertEquals(0f, bounds("list").top.value, 0.5f, "floating, the page starts at the top")
        assertEquals(bounds("stack-root").bottom.value, bounds("list").bottom.value, 0.5f)
    }

    @Test
    fun `the same four strips measure the same band in both modes`() {
        // The four sources the web's StatusStack lists (offline, reconnecting,
        // auth refresh, syncing) as four strips: the column's height is the
        // strips' height in both modes — only what the page does differs.
        val four = listOf("strip-1", "strip-2", "strip-3", "strip-4")
        val mode = mutableStateOf(StatusStackMode.INLINE)
        mount(compose, mode, stripes = four)
        assertEquals(96f, bounds("home-status-column").let { it.bottom - it.top }.value, 0.5f)
        val inlineListTop = bounds("list").top.value

        mode.value = StatusStackMode.FLOAT
        compose.waitForIdle()
        assertEquals(96f, bounds("home-status-column").let { it.bottom - it.top }.value, 0.5f)
        assertEquals(0f, bounds("list").top.value, 0.5f)
        assertTrue(inlineListTop >= 96f, "in place the list really did start under the band: $inlineListTop")
    }
}