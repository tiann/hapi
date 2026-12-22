package app.hapi.companion.feature.chat.blocks

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentReasoningBlock
import kotlin.math.abs
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * An expanded reasoning block that contains an inline image must give the
 * image its full placeholder box. The body used to be a
 * `Row(height(IntrinsicSize.Min))` around the reasoning Markdown: the image
 * span's intrinsic height answer is a degraded estimate (no text lines, width
 * capped at 320dp → 240dp), and the row pinned itself to it, so the text —
 * and with it the 3:4 placeholder (0.75 × the real 391dp column ≈ 293dp on a
 * 412dp screen) — was measured under a 240dp ceiling and the image box was
 * clipped (or, where the paragraph does not clamp, painted over the next
 * block in the transcript).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ReasoningInlineImageLayoutTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `an inline image inside an expanded reasoning block keeps its full placeholder box`() {
        compose.setContent {
            HapiTheme {
                CompositionLocalProvider(LocalChatMedia provides ChatMedia(imageLoader = null, generatedImageUrl = { null })) {
                    AgentReasoningBlockView(
                        AgentReasoningBlock(
                            id = "r1",
                            localId = null,
                            createdAt = 0,
                            invokedAt = null,
                            text = "Thinking about the chart.\n\n![chart](https://images.invalid/chart.png)",
                            meta = null,
                        ),
                    )
                }
            }
        }
        compose.onAllNodesWithTag("reasoning-toggle")[0].performClick()
        compose.waitForIdle()

        val image = compose.onNodeWithContentDescription("chart", useUnmergedTree = true)
            .assertIsDisplayed()
            .fetchSemanticsNode().boundsInRoot
        val body = compose.onNodeWithTag("reasoning-body", useUnmergedTree = true)
            .assertIsDisplayed()
            .fetchSemanticsNode().boundsInRoot

        // The placeholder reserves 3:4 of the measured column width (web
        // `max-w-full`); the body must not clamp it to an intrinsic estimate.
        val expectedHeightPx = image.width * 3f / 4f
        assertTrue(
            "image height ${image.height}px is clipped (expected ~${expectedHeightPx}px for width ${image.width}px; image=$image body=$body)",
            abs(image.height - expectedHeightPx) <= 2f,
        )
        assertTrue(
            "image bottom ${image.bottom} spills past the reasoning body bottom ${body.bottom}",
            image.bottom <= body.bottom + 0.5f,
        )
    }
}
