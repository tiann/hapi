package app.hapi.companion.feature.chat

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.roundToInt

/** The strip of scrim a phone leaves beside the sheet, for a finger to close it with (web: `100% - 3rem`). */
internal val THREAD_SIDE_PANEL_SCRIM_STRIP = 48.dp

/** A sheet is never wider than this (web: `max-w-[24rem]`). */
internal val THREAD_SIDE_PANEL_MAX_WIDTH = 384.dp

/** How the sheet comes in from the right: 200ms, `cubic-bezier(0.2, 0, 0, 1)` (web `thread-side-panel-in`). */
internal val PendingPanelEnterEasing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

/** How wide the sheet is in a space [availableWidth] wide: all but the scrim strip, at most the cap. */
internal fun threadSidePanelWidth(availableWidth: Dp): Dp =
    (availableWidth - THREAD_SIDE_PANEL_SCRIM_STRIP).coerceAtLeast(0.dp).coerceAtMost(THREAD_SIDE_PANEL_MAX_WIDTH)

/**
 * The shell of a panel that opens over the conversation, from its right edge
 * (web `ThreadSidePanel`): a sheet over a scrim that closes it when pressed.
 *
 * The sheet is the whole width short of [THREAD_SIDE_PANEL_SCRIM_STRIP], at
 * most [THREAD_SIDE_PANEL_MAX_WIDTH]: the strip left is the scrim, and a
 * press on it closes the sheet. It slides in from the right in 200ms while
 * the scrim fades in, and goes at once when closed, as the web's does. A
 * hairline runs down its left edge, just outside its own width.
 *
 * [header] is the title row, drawn with 12px around it (web: `p-3`); [body]
 * fills the rest under a hairline.
 */
@Composable
internal fun ThreadSidePanel(
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    sheetTag: String,
    header: @Composable RowScope.() -> Unit,
    body: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val closeLabel = stringResource(R.string.pending_close)
    Box(modifier.fillMaxSize()) {
        val scrimAlpha = remember { Animatable(0f) }
        LaunchedEffect(Unit) { scrimAlpha.animateTo(1f, tween(200, easing = FastOutSlowInEasing)) }
        Box(
            Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.2f * scrimAlpha.value))
                .clickable(onClick = onClose, role = Role.Button)
                .testTag("thread-side-panel-scrim")
                .semantics { contentDescription = closeLabel },
        )
        BoxWithConstraints(Modifier.align(Alignment.CenterEnd).fillMaxHeight(), propagateMinConstraints = true) {
            val sheetWidth = threadSidePanelWidth(maxWidth)
            // In from the right as it opens, by fractions of its own width.
            val slidIn = remember { Animatable(1f) }
            LaunchedEffect(Unit) { slidIn.animateTo(0f, tween(200, easing = PendingPanelEnterEasing)) }
            Box(
                Modifier
                    .offset { IntOffset(((sheetWidth + 1.dp).toPx() * slidIn.value).roundToInt(), 0) }
                    // The hairline's pixel is part of the sheet's width; the content is offset into what remains.
                    .width(sheetWidth + 1.dp)
                    .shadow(24.dp, RectangleShape, clip = false)
                    .background(tokens.bg)
                    .testTag(sheetTag),
            ) {
                Box(Modifier.width(1.dp).fillMaxHeight().background(tokens.border))
                Box(Modifier.offset(x = 1.dp).width(sheetWidth).fillMaxHeight()) {
                    Column(Modifier.fillMaxSize()) {
                        // The web's row: `flex items-center gap-2`.
                        Row(
                            Modifier.fillMaxWidth().padding(12.dp).testTag("thread-side-panel-header"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            content = header,
                        )
                        HorizontalDivider(thickness = 1.dp, color = tokens.border)
                        Column(Modifier.fillMaxWidth().weight(1f), content = body)
                    }
                }
            }
        }
    }
}

/**
 * A side panel's ✕: the web's outlined button as a 36px square with a 16px
 * glyph (web `ThreadSidePanelCloseButton`). The hairline is part of the 36.
 */
@Composable
internal fun ThreadSidePanelCloseButton(onClose: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val label = stringResource(R.string.pending_close)
    val shape = RoundedCornerShape(6.dp)
    Box(
        modifier
            .size(36.dp)
            .clip(shape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, shape)
            .clickable(role = Role.Button, onClick = onClose)
            .testTag("thread-side-panel-close")
            .semantics(mergeDescendants = true) { contentDescription = label; role = Role.Button },
        contentAlignment = Alignment.Center,
    ) {
        Icon(HapiIcons.Close, contentDescription = null, tint = tokens.fg, modifier = Modifier.size(16.dp))
    }
}
