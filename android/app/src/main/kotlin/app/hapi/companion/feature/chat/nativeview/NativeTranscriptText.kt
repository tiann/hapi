package app.hapi.companion.feature.chat.nativeview

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Typeface
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.style.ClickableSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.TextView
import app.hapi.companion.feature.chat.TranscriptLinkTarget
import app.hapi.companion.feature.chat.TranscriptRow
import app.hapi.companion.feature.chat.TranscriptStyle
import kotlin.math.abs

internal fun TranscriptRow.toNativeTranscriptText(onLink: ((TranscriptLinkTarget) -> Unit)?): CharSequence {
    if (inline.isEmpty() && (onLink == null || links.isEmpty())) return text
    return SpannableString(text).apply {
        for (run in inline) {
            val span = when (run.style) {
                TranscriptStyle.Strong -> StyleSpan(Typeface.BOLD)
                TranscriptStyle.Emphasis -> StyleSpan(Typeface.ITALIC)
                TranscriptStyle.Code -> TypefaceSpan("monospace")
            }
            setSpan(span, run.start, run.endExclusive, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        if (onLink != null) for (link in links) {
            val span = object : ClickableSpan() {
                override fun onClick(widget: View) = onLink(link.target)
                override fun updateDrawState(ds: TextPaint) { ds.isUnderlineText = true }
            }
            setSpan(span, link.start, link.endExclusive, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
    }
}

/** Keep TextView's selectable movement method; a short stationary tap may activate a link. */
@SuppressLint("AppCompatCustomView") // The Compose host uses a platform theme, not AppCompat widgets.
internal class NativeTranscriptText(context: Context) : TextView(context) {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var pressedLink: ClickableSpan? = null
    private var downX = 0f
    private var downY = 0f
    private var downAt = 0L

    init {
        setTextIsSelectable(true)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                pressedLink = if (hasSelection()) null else linkAt(event.x, event.y)
                downX = event.x
                downY = event.y
                downAt = event.eventTime
            }
            MotionEvent.ACTION_MOVE -> if (abs(event.x - downX) > slop || abs(event.y - downY) > slop) pressedLink = null
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> pressedLink = null
            MotionEvent.ACTION_UP -> {
                val link = pressedLink
                pressedLink = null
                val shortTap = event.eventTime - downAt < ViewConfiguration.getLongPressTimeout() &&
                    abs(event.x - downX) <= slop && abs(event.y - downY) <= slop
                val activate = link != null && shortTap && !hasSelection() && linkAt(event.x, event.y) === link
                val handled = super.onTouchEvent(event)
                if (activate && !hasSelection() && link != null) {
                    link.onClick(this)
                    return true
                }
                return handled
            }
        }
        val handled = super.onTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_DOWN && !handled) pressedLink = null
        return handled
    }

    private fun linkAt(x: Float, y: Float): ClickableSpan? {
        val styled = text as? Spanned ?: return null
        val paragraph = layout ?: return null
        val relativeY = y - totalPaddingTop + scrollY
        val relativeX = x - totalPaddingLeft + scrollX
        if (relativeY < 0 || relativeY >= paragraph.height) return null
        val line = paragraph.getLineForVertical(relativeY.toInt())
        if (relativeX < paragraph.getLineLeft(line) || relativeX >= paragraph.getLineRight(line)) return null
        val offset = getOffsetForPosition(x, y)
        if (offset !in styled.indices) return null
        return styled.getSpans(offset, offset, ClickableSpan::class.java).firstOrNull {
            offset >= styled.getSpanStart(it) && offset < styled.getSpanEnd(it)
        }
    }
}
