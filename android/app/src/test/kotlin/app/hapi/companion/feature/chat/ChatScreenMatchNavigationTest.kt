package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionContentMatch
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ChatScreenMatchNavigationTest {
    @get:Rule val compose = createComposeRule()

    private val matches = mutableStateOf(InSessionMatches())
    private val directions = mutableListOf<Int>()
    private var dismissed = 0

    @Test
    fun `only an active search shows the bar and it can be closed while loading`() {
        mount()
        navigation().assertDoesNotExist()

        compose.runOnIdle { matches.value = InSessionMatches(query = "needle", loading = true) }
        navigation().assertIsDisplayed().assertContentDescriptionEquals("Search match navigation")
        compose.onNodeWithContentDescription("Loading matches…").assertIsDisplayed()
        previous().assertIsNotEnabled()
        next().assertIsNotEnabled()
        close().assertIsEnabled().performClick()

        navigation().assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, dismissed) }
    }

    @Test
    fun `zero matches disable both arrows but leave close enabled`() {
        mount(InSessionMatches(query = "needle"))
        compose.onNodeWithText("—/0").assertIsDisplayed()
        compose.onNodeWithContentDescription("Loading matches…").assertDoesNotExist()
        previous().assertIsNotEnabled()
        next().assertIsNotEnabled()
        close().assertIsEnabled()
    }

    @Test
    fun `the bar says what it searched for and the close keeps its room`() {
        mount(results(count = 9, currentIndex = 1))
        // Web `HappyThread`'s bar: the word in quotes, then the count.
        compose.onNodeWithTag("chat_search_query").assertIsDisplayed()
        compose.onNodeWithText("\u201cneedle\u201d").assertIsDisplayed()
        compose.onNodeWithText("2/9").assertIsDisplayed()
        close().assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(1, dismissed) }
    }

    @Test
    fun `a long word is cut with an ellipsis rather than squeezing the close`() {
        mount(
            InSessionMatches(
                query = "a very long search phrase that cannot fit in the bar at all",
                matches = results(count = 2, currentIndex = 0).matches,
                total = 2,
                currentIndex = 0,
            ),
        )
        compose.onNodeWithTag("chat_search_query").assertIsDisplayed()
        close().assertIsEnabled().assertIsDisplayed()
        previous().assertIsDisplayed()
        next().assertIsDisplayed()
    }

    @Test
    fun `arrows send directions and the displayed position follows the model`() {
        mount(results(count = 5, currentIndex = 0))
        compose.onNodeWithText("1/5").assertIsDisplayed()

        next().assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(listOf(1), directions)
            matches.value = matches.value.copy(currentIndex = 1)
        }
        compose.onNodeWithText("2/5").assertIsDisplayed()

        previous().assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(listOf(1, -1), directions) }
    }

    @Test
    fun `either arrow can request recentering for a single match`() {
        mount(results(count = 1, currentIndex = 0))
        compose.onNodeWithText("1/1").assertIsDisplayed()

        previous().assertIsEnabled().performClick()
        next().assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(listOf(-1, 1), directions) }
    }

    @Test
    @Config(qualifiers = "ru-w412dp-h915dp-xxhdpi")
    fun `a capped result shows the loaded count and no position for an unmatched target`() {
        mount(results(count = 500, currentIndex = -1, total = 620))
        navigation().assertContentDescriptionEquals("Навигация по совпадениям поиска")
        compose.onNodeWithText("—/500+").assertIsDisplayed()
        compose.onNodeWithContentDescription("Следующее совпадение").assertIsEnabled()

        compose.runOnIdle { matches.value = matches.value.copy(currentIndex = 20) }
        compose.onNodeWithText("21/500+").assertIsDisplayed()
    }

    private fun mount(initial: InSessionMatches = InSessionMatches()) {
        matches.value = initial
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Box {
                    ChatScreenMatchNavigation(
                        matches = matches.value,
                        onNavigate = { directions.add(it) },
                        onDismiss = {
                            dismissed++
                            matches.value = InSessionMatches()
                        },
                    )
                }
            }
        }
    }

    private fun navigation() = compose.onNodeWithTag("chat_search_match_navigation")
    private fun previous() = compose.onNodeWithContentDescription("Previous search match")
    private fun next() = compose.onNodeWithContentDescription("Next search match")
    private fun close() = compose.onNodeWithContentDescription("Close search")

    private fun results(count: Int, currentIndex: Int, total: Int = count) = InSessionMatches(
        query = "needle",
        matches = List(count) { index ->
            SessionContentMatch(
                messageId = "m-$index",
                role = "assistant",
                seq = index.toLong(),
                createdAt = 0L,
                snippet = "needle",
                truncated = false,
            )
        },
        total = total,
        currentIndex = currentIndex,
    )
}
