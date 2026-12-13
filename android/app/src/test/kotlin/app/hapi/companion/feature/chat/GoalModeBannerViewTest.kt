package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The goal-mode banner as drawn ([GoalModeBanner]): the web's toast card over the composer
 * card's top with the web's gap, the web's width and place on a 412-wide screen, saying what
 * the kind and the objective say, closed by a touch.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class GoalModeBannerViewTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun mount(kind: GoalBannerKind): () -> Int {
        var dismissed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Box(Modifier.fillMaxSize()) {
                    // Where the composer card stands: 88 tall (the web's on this screen) with 35 under it.
                    Box(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .height(123.dp)
                            .background(Color.LightGray)
                            .testTag("stand-in-composer"),
                    )
                    GoalModeBanner(
                        banner = GoalBanner(kind, "Ship the pagination fix"),
                        bottom = 123.dp,
                        onDismiss = { dismissed++ },
                    )
                }
            }
        }
        compose.waitForIdle()
        return { dismissed }
    }

    private fun androidx.compose.ui.unit.DpRect.width() = right - left

    @Test
    fun `it is the web's card - 360 wide 26 from the left, its bottom 12 above the composer card, saying the kind and the objective`() {
        mount(GoalBannerKind.ENTERED)
        val composer = compose.onNodeWithTag("stand-in-composer").getBoundsInRoot()
        val banner = compose.onNodeWithTag("goal-banner").getBoundsInRoot()
        assertEquals(360.dp, banner.width())
        assertEquals(26.dp, banner.left)
        assertEquals(composer.top - 12.dp, banner.bottom)
        compose.onNodeWithTag("goal-banner-title", useUnmergedTree = true).assertTextEquals("Goal mode")
        compose.onNodeWithTag("goal-banner-body", useUnmergedTree = true).assertTextEquals("Ship the pagination fix")
        compose.onNodeWithTag("goal-banner-close", useUnmergedTree = true).assertExists()
    }

    @Test
    fun `exited says so, and a touch on the card closes it`() {
        val dismissed = mount(GoalBannerKind.EXITED)
        compose.onNodeWithTag("goal-banner-title", useUnmergedTree = true).assertTextEquals("Goal mode exited")
        compose.onNodeWithTag("goal-banner-body", useUnmergedTree = true).assertTextEquals("Ship the pagination fix")
        compose.runOnIdle { assertEquals(0, dismissed()) }
        compose.onNodeWithTag("goal-banner").performClick()
        compose.runOnIdle { assertEquals(1, dismissed()) }
    }

    @Test
    fun `cleared says so`() {
        mount(GoalBannerKind.CLEARED)
        compose.onNodeWithTag("goal-banner-title", useUnmergedTree = true).assertTextEquals("Goal mode ended")
        compose.onNodeWithTag("goal-banner-body", useUnmergedTree = true).assertTextEquals("Ship the pagination fix")
    }
}
