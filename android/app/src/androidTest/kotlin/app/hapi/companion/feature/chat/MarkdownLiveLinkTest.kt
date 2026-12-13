package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.markdown.HrefDecision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class MarkdownLiveLinkTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun linksRetainHitTargetsAndUseLatestRouteAfterProseUpdates() {
        val source = mutableStateOf("[Readable link](https://example.test/docs) while writing.")
        val calls = mutableListOf<String>()
        fun makeHandler(owner: String) = object : MarkdownLinkHandler {
            override fun onUrl(url: String, decision: HrefDecision) { calls += "$owner:$url" }
            override fun onFilePath(path: String, line: Int?) = error("Not a file")
            override fun onSessionReference(sessionId: String) = error("Not a session")
            override fun onSpaRoute(target: String) = error("Not a route")
        }
        val handler = mutableStateOf<MarkdownLinkHandler>(makeHandler("first"))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalMarkdownLinkHandler provides handler.value) {
                    SelectionContainer { Markdown(source.value) }
                }
            }
        }
        fun tapCurrentLink() {
            val node = compose.onNodeWithText("Readable link", substring = true, useUnmergedTree = true)
            val layouts = mutableListOf<TextLayoutResult>()
            node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { assertTrue(it(layouts)) }
            val layout = layouts.single()
            assertEquals(1, layout.layoutInput.text.getLinkAnnotations(0, layout.layoutInput.text.length).size)
            val point = layout.getBoundingBox(4).center
            node.performTouchInput { click(point) }
        }
        tapCurrentLink()
        compose.runOnIdle { assertEquals(listOf("first:https://example.test/docs"), calls) }
        compose.runOnIdle {
            source.value = "[Readable link](https://example.test/docs) while writing a longer revision."
            handler.value = makeHandler("latest")
        }
        tapCurrentLink()
        compose.runOnIdle { assertEquals(listOf("first:https://example.test/docs", "latest:https://example.test/docs"), calls) }
    }
}
