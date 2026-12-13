package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiDialogError
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.ForkPreviewView

/**
 * Confirmation dialog fed by the hub `fork-preview` answer (web
 * `components/AssistantChat/ForkPreviewDialog.tsx`): kept turns above the cut,
 * the boundary badge and excluded boundary message below it, and — for rewind —
 * the deleted region with destructive emphasis.
 */
@Composable
fun ForkPreviewDialog(
    view: ForkPreviewView,
    prefixMayHaveMore: Boolean,
    stale: Boolean,
    loading: Boolean,
    pending: Boolean,
    onCancel: () -> Unit,
    onConfirm: () -> Unit,
    refusal: DialogRefusal? = null,
    /** DSH historical fork: the copy keeps the native history up to the
     *  previous completed round in the same directory, with no file rollback. */
    dshHistorical: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val rewind = view.kind == "rewind"
    val destructiveText = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
    val destructiveBorder = if (tokens.isDark) Color(0xFFB91C1C) else HapiPalette.red400
    val rewindUserBorder = if (tokens.isDark) Color(0xFF991B1B) else Color(0xFFFCA5A5)

    HapiAlertDialog(
        onDismissRequest = { if (!pending) onCancel() },
        edgeInset = 12.dp,
        title = {
            Text(stringResource(if (rewind) R.string.fork_preview_rewind_title else R.string.fork_preview_title))
        },
        content = {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // `HapiAlertDialog`'s `content` slot already constrains max height (75% of window) and scrolls.
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .border(1.dp, tokens.subtleBg, RoundedCornerShape(8.dp))
                        .clip(RoundedCornerShape(8.dp))
                        .padding(12.dp)
                        .testTag("fork-preview-thread"),
                ) {
                        if (view.keptTurns.isNotEmpty()) {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                view.keptTurns.forEach { turn ->
                                    val isUser = turn.role == "user"
                                    val bubbleModifier = if (isUser) {
                                        Modifier
                                            .align(Alignment.End)
                                            .clip(RoundedCornerShape(12.dp))
                                            .background(tokens.subtleBg)
                                            .padding(horizontal = 12.dp, vertical = 8.dp)
                                    } else {
                                        Modifier.align(Alignment.Start)
                                    }
                                    Column(modifier = bubbleModifier) {
                                        Text(
                                            text = stringResource(
                                                if (isUser) R.string.fork_preview_role_user else R.string.fork_preview_role_assistant,
                                            ).uppercase(),
                                            fontSize = 10.sp,
                                            lineHeight = 14.sp,
                                            color = hint,
                                            letterSpacing = 0.5.sp,
                                            modifier = Modifier.padding(bottom = 2.dp),
                                        )
                                        Text(
                                            text = turn.text,
                                            style = MaterialTheme.typography.bodyMedium,
                                            maxLines = 3,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                Text(
                                    text = stringResource(
                                        if (rewind) R.string.fork_preview_kept_stays else R.string.fork_preview_kept_above,
                                    ),
                                    fontSize = 10.sp,
                                    lineHeight = 14.sp,
                                    color = hint,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                if (prefixMayHaveMore) {
                                    Text(
                                        text = stringResource(R.string.fork_preview_no_text_preview),
                                        fontSize = 12.sp,
                                        lineHeight = 16.sp,
                                        color = hint,
                                        textAlign = TextAlign.Center,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        } else {
                            Text(
                                text = stringResource(
                                    when {
                                        prefixMayHaveMore -> R.string.fork_preview_no_text_preview
                                        rewind -> R.string.fork_preview_rewind_empty_prefix
                                        else -> R.string.fork_preview_empty_prefix
                                    },
                                ),
                                fontSize = 12.sp,
                                lineHeight = 16.sp,
                                color = hint,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        if (view.kind != "current" || view.boundaryText != null || view.counts.excluded > 0) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 12.dp)
                                    .testTag("fork-preview-boundary"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(Modifier.weight(1f).height(1.dp).background(tokens.link))
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(tokens.link)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    Text(
                                        text = stringResource(
                                            if (rewind) R.string.fork_preview_rewind_boundary_badge else R.string.fork_preview_boundary_badge,
                                        ),
                                        fontSize = 10.sp,
                                        lineHeight = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = tokens.bg,
                                    )
                                }
                                Box(Modifier.weight(1f).height(1.dp).background(tokens.link))
                            }

                            view.boundaryText?.let { boundaryText ->
                                val borderColor = if (rewind) destructiveBorder else tokens.link
                                val labelColor = if (rewind) destructiveText else tokens.link
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .drawBehind {
                                            val strokeWidth = 2.dp.toPx()
                                            val dash = 5.dp.toPx()
                                            val radius = 12.dp.toPx()
                                            drawRoundRect(
                                                color = borderColor,
                                                cornerRadius = CornerRadius(radius, radius),
                                                style = Stroke(
                                                    width = strokeWidth,
                                                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(dash, dash)),
                                                ),
                                            )
                                        }
                                        .padding(horizontal = 12.dp, vertical = 8.dp)
                                        .testTag("fork-preview-boundary-message"),
                                ) {
                                    Text(
                                        text = stringResource(
                                            if (rewind) R.string.fork_preview_rewind_session_start else R.string.fork_preview_new_session_start,
                                        ).uppercase(),
                                        fontSize = 10.sp,
                                        lineHeight = 14.sp,
                                        color = labelColor,
                                        letterSpacing = 0.5.sp,
                                        modifier = Modifier.padding(bottom = 2.dp),
                                    )
                                    Text(
                                        text = boundaryText,
                                        style = MaterialTheme.typography.bodyMedium,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            if (rewind && (view.excludedTurns.isNotEmpty() || view.excludedTruncated)) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 8.dp)
                                        .testTag("fork-preview-excluded"),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    view.excludedTurns.forEach { turn ->
                                        val isUser = turn.role == "user"
                                        val modifier = if (isUser) {
                                            Modifier
                                                .align(Alignment.End)
                                                .alpha(0.7f)
                                                .border(1.dp, rewindUserBorder, RoundedCornerShape(12.dp))
                                                .padding(horizontal = 12.dp, vertical = 8.dp)
                                        } else {
                                            Modifier.align(Alignment.Start).alpha(0.5f)
                                        }
                                        Column(modifier = modifier) {
                                            Text(
                                                text = stringResource(
                                                    if (isUser) R.string.fork_preview_role_user else R.string.fork_preview_role_assistant,
                                                ).uppercase(),
                                                fontSize = 10.sp,
                                                lineHeight = 14.sp,
                                                color = destructiveText,
                                                letterSpacing = 0.5.sp,
                                                modifier = Modifier.padding(bottom = 2.dp),
                                            )
                                            Text(
                                                text = turn.text,
                                                style = MaterialTheme.typography.bodyMedium.copy(
                                                    textDecoration = if (isUser) TextDecoration.None else TextDecoration.LineThrough,
                                                ),
                                                maxLines = 3,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    Text(
                                        text = if (view.excludedTruncated) {
                                            stringResource(R.string.fork_preview_excluded_truncated, view.excludedHidden)
                                        } else {
                                            stringResource(R.string.fork_preview_deleted_below)
                                        },
                                        fontSize = 10.sp,
                                        lineHeight = 14.sp,
                                        color = destructiveText,
                                        textAlign = TextAlign.Center,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        }
                }

                val captionRes = when {
                    rewind -> R.string.fork_preview_rewind_below
                    view.kind == "message" -> R.string.fork_preview_below
                    view.kind == "latestCompleted" || (view.kind == "current" && view.counts.excluded > 0) ->
                        R.string.fork_preview_latest_completed_tail
                    else -> R.string.fork_preview_current_tail
                }
                Text(
                    text = stringResource(captionRes),
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    color = hint,
                )

                if (dshHistorical) {
                    Text(
                        text = stringResource(R.string.fork_preview_dsh_note),
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        color = hint,
                        modifier = Modifier.testTag("fork-preview-dsh-note"),
                    )
                }

                if (stale) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(6.dp))
                            .background(tokens.subtleBg)
                            .padding(12.dp)
                            .testTag("fork-preview-stale"),
                    ) {
                        Text(
                            text = stringResource(R.string.fork_preview_stale_notice),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }

                if (refusal != null) {
                    Box(Modifier.fillMaxWidth().testTag("fork-preview-error")) {
                        HapiDialogError(refusal.words())
                    }
                }
            }
        },
        footer = {
            val busy = pending || loading
            HapiDialogDismissButton(
                label = stringResource(R.string.chat_cancel),
                onClick = onCancel,
                enabled = !pending,
                modifier = Modifier.weight(1f).let { if (busy) it.alpha(0.6f) else it },
            )
            HapiDialogConfirmButton(
                label = stringResource(if (rewind) R.string.fork_preview_rewind_confirm else R.string.fork_preview_confirm),
                onClick = onConfirm,
                enabled = !busy,
                variant = if (rewind) HapiButtonVariant.Destructive else HapiButtonVariant.Filled,
                modifier = Modifier.weight(1f).let { if (busy) it.alpha(0.6f) else it }.testTag("fork-preview-confirm"),
            )
        },
    )
}

/**
 * Shown when `POST /fork-preview` fails with a non-404 error (web `ConfirmDialog`
 * for `forkFlow.errorMessage`). Connect-level errors offer Retry; hub rejections
 * offer Dismiss.
 */
@Composable
fun ForkPreviewErrorDialog(
    error: ForkPreviewErrorUi,
    loading: Boolean,
    onRetry: () -> Unit,
    onDismiss: () -> Unit,
) {
    val rewind = error.intent == "rewind"
    HapiAlertDialog(
        onDismissRequest = { if (!loading) onDismiss() },
        title = {
            Text(stringResource(if (rewind) R.string.chat_history_rewind_confirm_title else R.string.chat_history_fork_confirm_title))
        },
        text = {
            Box(Modifier.padding(top = 8.dp)) {
                Text(
                    text = error.refusal.words(),
                    style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
                )
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(if (error.canRetry) R.string.chat_retry else R.string.fork_preview_error_dismiss),
                onClick = if (error.canRetry) onRetry else onDismiss,
                enabled = !loading,
            )
        },
    )
}
