package app.hapi.companion.feature.chat

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens

/**
 * What the line over the composer says of a send it could not make (web
 * `ComposerSendError.message`): the page's own sentence of the send's
 * [ResumeFailure] (`words.message` of `resumeFailure`), or the error's own
 * message, or the page's fallback (`classifySendError`).
 */
sealed interface SendErrorWords {
    /** The page's sentence for what kept the session from coming back. */
    data class Resume(val failure: ResumeFailure) : SendErrorWords

    /** What the error itself said, when anything (web `error.message`); else the page's fallback. */
    data class Own(val message: String?) : SendErrorWords
}

/**
 * The composer's line about a send it could not make (web `ComposerSendError`):
 * [words] is what it says, and [reopen] is offered while the hub refused the
 * send as `session_inactive` and the session can come back (web: the line's
 * action, `chat.sendError.sessionInactive.action`).
 */
data class ComposerSendError(
    val words: SendErrorWords,
    val reopen: Boolean,
)

/**
 * The line's words in the page's language: the page's sentence of the send's
 * [ResumeFailure], else what the error said — and, when it said nothing, the
 * page's own (`chat.sendError.fallback`, as the web's `classifySendError`).
 */
internal fun SendErrorWords.words(context: Context): String = when (this) {
    is SendErrorWords.Resume -> failure.message(context)
    is SendErrorWords.Own -> message?.trim()?.takeIf { it.isNotEmpty() } ?: context.getString(R.string.chat_send_error_fallback)
}

/** [words] where it is composed. */
@Composable
internal fun SendErrorWords.words(): String = words(LocalContext.current)

/**
 * The line over the composer about a send it could not make (web
 * `data-testid="composer-send-error"`): `mb-2 flex items-center justify-between
 * gap-3 rounded-md bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-red-600`,
 * 8 above the composer's card; with the action when there is one (`rounded-md
 * border border-red-300 px-2 py-1 text-xs font-medium text-red-700`). While
 * the composer shows it, the card under it has a 1px ring in `red-500` (web
 * `ring-1 ring-red-500`) — [ComposerSendErrorRing] draws that.
 */
@Composable
internal fun ComposerSendErrorLine(error: ComposerSendError, modifier: Modifier = Modifier, reopenPending: Boolean = false, onReopen: (() -> Unit)? = null) {
    Row(
        modifier
            .padding(bottom = 8.dp)
            .testTag("composer-send-error")
            .fillMaxWidth()
            .background(MaterialTheme.hapiTokens.subtleBg, RoundedCornerShape(6.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
    ) {
        Text(
            text = error.words.words(),
            style = HapiTypography.wholeLines(TextStyle(fontSize = 14.sp, lineHeight = 20.sp, letterSpacing = 0.sp)),
            color = HapiPalette.red600,
            modifier = Modifier.weight(1f),
        )
        if (error.reopen && onReopen != null) {
            ReopenWordButton(pending = reopenPending, onClick = onReopen)
        }
    }
}

/**
 * The line above the composer after a stop (P6s): the stop interrupted a
 * prompt. When the words went back into an empty composer the line says so and
 * is done — sending them again is the composer's own button; when the box
 * already held the reader's draft the line says the prompt was not put back,
 * and offers to dismiss. Drawn in the same place the send error uses (web
 * `useStopSession` hands the prompt back through the keyboard's own seam,
 * where the composer's notices live).
 */
@Composable
internal fun InterruptedPromptLine(
    notice: InterruptedPromptNotice,
    modifier: Modifier = Modifier,
    onDismiss: (() -> Unit)? = null,
) {
    Row(
        modifier
            .padding(bottom = 8.dp)
            .testTag("composer-interrupted-prompt")
            .fillMaxWidth()
            .background(MaterialTheme.hapiTokens.subtleBg, RoundedCornerShape(6.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
    ) {
        Text(
            text = stringResource(
                if (notice.restored) R.string.chat_interrupted_prompt_restored else R.string.chat_interrupted_prompt_kept,
            ),
            style = HapiTypography.wholeLines(TextStyle(fontSize = 14.sp, lineHeight = 20.sp, letterSpacing = 0.sp)),
            color = HapiPalette.red700,
            modifier = Modifier.weight(1f),
        )
        if (onDismiss != null) {
            Text(
                text = stringResource(R.string.chat_interrupted_prompt_dismiss),
                style = HapiTypography.wholeLines(HapiTypography.caption.copy(fontWeight = FontWeight.Medium)),
                color = HapiPalette.red700,
                modifier = Modifier
                    .testTag("composer-interrupted-prompt-dismiss")
                    .clip(RoundedCornerShape(6.dp))
                    .border(1.dp, HapiPalette.red300, RoundedCornerShape(6.dp))
                    .clickable(onClick = onDismiss)
                    .heightIn(min = 26.dp)
                    .padding(horizontal = 8.dp, vertical = 4.dp)
                    .wrapContentHeight(Alignment.CenterVertically),
            )
        }
    }
}

/** The line's action (web `composer-send-error-action`): a small outlined word in `red-700`. */
@Composable
private fun ReopenWordButton(pending: Boolean, onClick: () -> Unit) {
    Text(
        text = stringResource(R.string.sessions_action_reopen),
        style = HapiTypography.wholeLines(HapiTypography.caption.copy(fontWeight = FontWeight.Medium)),
        color = HapiPalette.red700,
        modifier = Modifier
            .testTag("composer-send-error-action")
            .alpha(if (pending) 0.6f else 1f)
            .clip(RoundedCornerShape(6.dp))
            .border(1.dp, HapiPalette.red300, RoundedCornerShape(6.dp))
            .clickable(enabled = !pending, onClick = onClick)
            // `px-2 py-1` round a 16px line: 26 tall, whatever the label's own line box (the minimum
            // before the padding: after it, it would measure the label alone).
            .heightIn(min = 26.dp)
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .wrapContentHeight(Alignment.CenterVertically),
    )
}

/**
 * `ring-1 ring-red-500` round the composer's card while it shows a send it could
 * not make: a 1dp red line just **outside** the card's own edge ([cornerRadius]
 * is the card's; the ring's is half the line more). A box-shadow ring takes no
 * room and is not clipped by the card; neither is this — it is drawn behind the
 * card, a pixel past its bounds on every side, before the card clips what is its.
 */
internal fun Modifier.sendErrorRing(cornerRadius: Dp): Modifier = drawBehind {
    val line = 1.dp.toPx()
    val radius = cornerRadius.toPx() + line / 2
    drawRoundRect(
        color = HapiPalette.red500,
        topLeft = Offset(-line / 2, -line / 2),
        size = Size(size.width + line, size.height + line),
        cornerRadius = CornerRadius(radius, radius),
        style = Stroke(width = line),
    )
}
