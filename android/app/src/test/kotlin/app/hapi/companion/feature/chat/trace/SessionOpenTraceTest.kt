package app.hapi.companion.feature.chat.trace

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SessionOpenTraceTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `tracker records open timeline from first row through settle`() {
        var clock = 1_000L
        val tracker = SessionOpenTraceTracker(nowMs = { clock })
        tracker.beginOpen("s1", fromCache = false, initialRows = 0)
        clock = 1_045L
        tracker.markFirstRow(12)
        tracker.recordLeg(OpenTraceLegKind.LATEST, startTimestampMs = 1_005L, endTimestampMs = 1_045L, rows = 12)
        clock = 1_120L
        tracker.recordLeg(OpenTraceLegKind.DETAIL, startTimestampMs = 1_010L, endTimestampMs = 1_120L)
        tracker.finish(rowCount = 12)

        val t = tracker.trace.value!!
        assertTrue(t.done)
        assertEquals(45L, t.firstRowMs)
        assertEquals(120L, t.settledMs)
        assertEquals(2, t.legs.size)
    }

    @Test
    fun `a warm store is not a drawn row and drawing can arrive after requests settle`() {
        var clock = 1_030L
        val tracker = SessionOpenTraceTracker(nowMs = { clock })
        tracker.beginOpen("s1", fromCache = true, initialRows = 12, startedAtMs = 1_000L)
        assertEquals(30L, tracker.trace.value?.firstRowMs)
        assertEquals(null, tracker.trace.value?.firstContentDrawMs)
        clock = 1_060L
        tracker.finish(12)
        clock = 1_085L
        tracker.markFirstContentDraw()
        clock = 1_100L
        tracker.markFirstContentDraw()
        assertEquals(85L, tracker.trace.value?.firstContentDrawMs)
        assertEquals(60L, tracker.trace.value?.settledMs)
    }

    @Test
    fun `dialog displays cached summary and request leg table`() {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SessionOpenTraceDialog(
                    trace = SessionOpenTrace(
                        sessionId = "s1",
                        openedAtMs = 1_000L,
                        fromCache = true,
                        firstRowMs = 0L,
                        settledMs = 180L,
                        rowCount = 24,
                        legs = listOf(
                            SessionOpenTraceLeg(OpenTraceLegKind.CATCH_UP, startMs = 10L, totalMs = 140L, rows = 24),
                            SessionOpenTraceLeg(OpenTraceLegKind.DETAIL, startMs = 15L, totalMs = 95L),
                        ),
                        done = true,
                    ),
                    onDismiss = {},
                )
            }
        }
        composeRule.onNodeWithTag("session-open-trace-dialog").assertIsDisplayed()
        composeRule.onNodeWithText("Catch-up").assertIsDisplayed()
        composeRule.onNodeWithText("Detail").assertIsDisplayed()
    }
}
