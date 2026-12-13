package app.hapi.companion.feature.chat

import android.os.SystemClock
import android.text.Selection
import android.text.Spannable
import android.text.Spanned
import android.text.style.ClickableSpan
import android.view.MotionEvent
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import app.hapi.companion.feature.chat.nativeview.NativeTranscript
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class RichTranscriptInteractionTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @OptIn(ExperimentalTestApi::class)
    @Test fun samePlanKeepsReadableCopyAndLinkActionInBothHosts() {
        val raw = "***Combined*** `code`\n[Open link](https://example.test)"
        val plan = runBlocking { MarkdownRenderCache().transcriptRichPlan(raw, preserveSoftBreaks = true) }
        check(plan is TranscriptRichPlan.Rich)
        val row = plan.toTranscriptRow("shared-rich", revision = 1)
        val requests = mutableListOf<TranscriptLinkTarget>()
        lateinit var native: NativeTranscript
        compose.setContent {
            Column {
                SelectionContainer {
                    BasicText(remember { row.toComposeText { requests += it } })
                }
                AndroidView(
                    factory = { context -> NativeTranscript(context, onLink = { requests += it }).also { native = it } },
                    update = { it.submitRows(listOf(row)) },
                    modifier = Modifier.fillMaxWidth().height(140.dp),
                )
            }
        }
        assertEquals(raw, row.copyText)
        val target = row.links.single().target
        compose.onNodeWithText(row.text).performFirstLinkClick()
        compose.runOnIdle {
            assertEquals(listOf(target), requests)
            val body = native.findViewHolderForAdapterPosition(0)!!.itemView as TextView
            assertEquals(row.text, body.text.toString())
            assertTrue(body.isTextSelectable)
            val styled = body.text as Spanned
            val span = styled.getSpans(0, styled.length, ClickableSpan::class.java).single()
            assertEquals(row.links.single().start, styled.getSpanStart(span))
            assertEquals(row.links.single().endExclusive, styled.getSpanEnd(span))

            val middle = (styled.getSpanStart(span) + styled.getSpanEnd(span)) / 2
            val line = body.layout.getLineForOffset(middle)
            val x = body.totalPaddingLeft + body.layout.getPrimaryHorizontal(middle)
            val y = body.totalPaddingTop + (body.layout.getLineTop(line) + body.layout.getLineBottom(line)) / 2f
            fun tap(duration: Long) {
                val now = SystemClock.uptimeMillis()
                val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
                val up = MotionEvent.obtain(now, now + duration, MotionEvent.ACTION_UP, x, y, 0)
                try { body.dispatchTouchEvent(down); body.dispatchTouchEvent(up) } finally { down.recycle(); up.recycle() }
            }
            tap(duration = 16)
            assertEquals(listOf(target, target), requests)
            tap(duration = 1000)
            assertEquals("Long-press doesn't open a link", listOf(target, target), requests)
            Selection.setSelection(body.text as Spannable, 0, 4)
            tap(duration = 16)
            assertEquals("An active selection doesn't open its link", listOf(target, target), requests)
        }
    }
}
