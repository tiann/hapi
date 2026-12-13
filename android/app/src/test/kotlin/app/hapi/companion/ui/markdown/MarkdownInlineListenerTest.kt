package app.hapi.companion.ui.markdown

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.text.LinkAnnotation
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

class MarkdownInlineListenerTest {
    @Test fun `equal routes are stable across revisions and all taps reach the latest handler`() {
        val calls = mutableListOf<String>()
        fun handler(id: String) = object : MarkdownLinkHandler {
            override fun onUrl(url: String, decision: HrefDecision) { calls += "$id url $url" }
            override fun onFilePath(path: String, line: Int?) { calls += "$id file $path:$line" }
            override fun onSessionReference(sessionId: String) { calls += "$id session $sessionId" }
            override fun onSpaRoute(target: String) { calls += "$id page $target" }
        }
        val owner = mutableStateOf(handler("old") as MarkdownLinkHandler)
        val path = MarkdownInlineAction.File("src/main.kt", 24)
        val oldAction = MarkdownInlineListener(owner, path)
        val original = LinkAnnotation.Clickable("path", linkInteractionListener = oldAction)
        val next = LinkAnnotation.Clickable("path", linkInteractionListener = MarkdownInlineListener(owner, path.copy()))
        assertEquals(original, next)
        assertNotEquals(oldAction, MarkdownInlineListener(owner, path.copy(line = null)))
        assertNotEquals(oldAction, MarkdownInlineListener(mutableStateOf(owner.value), path))
        owner.value = handler("new")
        oldAction.onClick(original)
        for (action in listOf(
            MarkdownInlineAction.Session("session-1"),
            MarkdownInlineAction.Page("settings"),
            MarkdownInlineAction.Url("https://example.test", HrefPolicy.classify("https://example.test")),
        )) MarkdownInlineListener(owner, action).onClick(original)
        assertEquals(listOf("new file src/main.kt:24", "new session session-1", "new page settings", "new url https://example.test"), calls)
    }
}
