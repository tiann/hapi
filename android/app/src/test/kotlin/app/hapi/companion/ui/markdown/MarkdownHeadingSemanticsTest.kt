package app.hapi.companion.ui.markdown

import android.app.Application
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6h — a markdown heading is a heading to a reader, as it is on the web
 * (`markdown-text.tsx` renders `h1`–`h6` as their real elements).
 *
 * The type stays what `headingStyle` already set (only the role is added), and
 * a heading keeps its own node: the paragraphs around it are not merged into
 * it, so a reader meets the section title alone and can jump to it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class MarkdownHeadingSemanticsTest {

    @get:Rule val compose = createComposeRule()

    @Test
    fun `a heading reads as a heading and its paragraph stays its own node`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Markdown("# Release notes\n\nBody text under it.")
            }
        }

        compose.onNodeWithText("Release notes")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit))
        compose.onNodeWithText("Body text under it.")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Heading))
        // Neither is folded into the other: one node each.
        compose.onAllNodesWithText("Release notes").assertCountEquals(1)
        compose.onAllNodesWithText("Body text under it.").assertCountEquals(1)
    }

    @Test
    fun `every level of heading carries the role`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Markdown("## Level two\n\n### Level three\n\n#### Level four")
            }
        }

        for (text in listOf("Level two", "Level three", "Level four")) {
            compose.onNodeWithText(text)
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit))
        }
    }
}
