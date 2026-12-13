package app.hapi.companion.feature.chat

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration

private val transcriptLinkStyles = TextLinkStyles(style = SpanStyle(textDecoration = TextDecoration.Underline))

/** No link opens a URI by itself; hosts without a handler show readable, non-clickable labels. */
internal fun TranscriptRow.toComposeText(
    onLink: ((TranscriptLinkTarget) -> Unit)? = null,
): AnnotatedString = buildAnnotatedString {
    append(text)
    for (run in inline) {
        val style = when (run.style) {
            TranscriptStyle.Strong -> SpanStyle(fontWeight = FontWeight.Bold)
            TranscriptStyle.Emphasis -> SpanStyle(fontStyle = FontStyle.Italic)
            TranscriptStyle.Code -> SpanStyle(fontFamily = FontFamily.Monospace)
        }
        addStyle(style, run.start, run.endExclusive)
    }
    if (onLink != null) {
        for (link in links) {
            addLink(
                LinkAnnotation.Clickable(
                    tag = "transcript-link:${link.start}",
                    styles = transcriptLinkStyles,
                    linkInteractionListener = LinkInteractionListener { onLink(link.target) },
                ),
                link.start,
                link.endExclusive,
            )
        }
    }
}
