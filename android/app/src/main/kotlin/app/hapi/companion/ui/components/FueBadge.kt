package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.max
import kotlin.math.min

/**
 * The first-sighting badge and its explainer (web `Fue.tsx`, driven by
 * `use-fue.ts`): a small amber dot on an affordance the operator has not met
 * yet, pulsing until they use it, and one callout that says what it does — the
 * dot and the callout both gone for good once the callout is acknowledged.
 *
 * The dot is not a counter: a feature that also counts something (the
 * scratchlist's stashed drafts) shows the onboarding dot *or* the count, never
 * both, and the dot only takes a corner no other marker claims — the session
 * list's "filters are on" dot wins that corner (the web draws the badge on an
 * uncustomized view only).
 */


/**
 * Web `FueDot`: an 8px amber circle in the corner of the affordance it marks.
 * [pulsing] while the feature is unseen — before the operator has touched it;
 * a still dot once they are reading the explainer.
 */
@Composable
internal fun FueDot(
    label: String,
    modifier: Modifier = Modifier,
    pulsing: Boolean = true,
) {
    val alpha = if (pulsing) rememberPulseAlpha(label = "fue-dot") else 1f
    Box(
        modifier = modifier
            .size(8.dp)
            .alpha(alpha)
            // Web `bg-amber-500`.
            .background(HapiPalette.amber500, CircleShape)
            .testTag("fue-dot")
            .semantics { contentDescription = label },
    )
}

/** What one explainer says: the host reads the strings (its four locales are its own). */
internal data class FueCalloutTexts(
    val title: String,
    val body: String,
    val dismissLabel: String,
    val closeLabel: String,
    /** "Got it" or the ✕: the operator has read it, and the feature is never introduced again. */
    val onDismiss: () -> Unit,
)

/** Web's default panel width (`FueCallout`'s `width ?? 256`). */
internal val FueCalloutWidth = 256.dp

/**
 * Web `FueCallout`'s panel: the title in amber over the explanation, a ✕ in the
 * corner and an affirmative "Got it". Nothing disappears on its own — reading
 * speed varies, and a popover that vanishes undercuts the operator's control.
 */
@Composable
internal fun FueCalloutCard(
    texts: FueCalloutTexts,
    modifier: Modifier = Modifier,
    tag: String? = null,
) {
    val shape = RoundedCornerShape(8.dp)
    // Web `border-2 border-amber-500`, the title `text-amber-500`, the button `bg-amber-500`.
    val amber = HapiPalette.amber500
    Surface(
        color = MaterialTheme.hapiTokens.dialogBg,
        contentColor = MaterialTheme.hapiTokens.fg,
        shape = shape,
        shadowElevation = 12.dp,
        modifier = modifier
            .width(FueCalloutWidth)
            .border(2.dp, amber, shape)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier)
            .semantics { contentDescription = texts.title },
    ) {
        Column(Modifier.padding(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = texts.title,
                        color = amber,
                        style = HapiTypography.caption.copy(fontSize = 12.sp, fontWeight = FontWeight.SemiBold),
                    )
                    Text(
                        text = texts.body,
                        color = MaterialTheme.hapiTokens.fg,
                        style = HapiTypography.caption.copy(fontSize = 12.sp, lineHeight = 17.sp),
                    )
                }
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(20.dp)
                        .clip(CircleShape)
                        .clickable(onClick = texts.onDismiss)
                        .testTag("fue-callout-close")
                        .semantics { contentDescription = texts.closeLabel },
                ) {
                    Icon(
                        HapiIcons.X,
                        contentDescription = null,
                        tint = MaterialTheme.hapi.hint,
                        modifier = Modifier.size(12.dp),
                    )
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                Surface(
                    color = amber,
                    contentColor = Color.White,
                    shape = RoundedCornerShape(6.dp),
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(onClick = texts.onDismiss)
                        .testTag("fue-got-it"),
                ) {
                    Text(
                        text = texts.dismissLabel,
                        style = HapiTypography.caption.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }
}

/** Where a callout lands, and on which side of its affordance. */
internal data class FueCalloutPlacement(val offset: IntOffset, val above: Boolean)

/**
 * Web `computeFueCalloutPlacement` for a phone window: float above the
 * affordance with [gap] between them, or under it when there is no room above;
 * line the panel's left edge up with the affordance's and pull it back inside
 * the window's [margin]. Pure, so the arithmetic is testable on its own.
 */
internal fun computeFueCalloutPlacement(
    anchor: IntRect,
    panelWidth: Int,
    panelHeight: Int,
    window: IntSize,
    gap: Int = 8,
    margin: Int = 8,
): FueCalloutPlacement {
    val minLeft = margin
    val maxLeft = max(minLeft, window.width - panelWidth - margin)
    val left = min(max(anchor.left, minLeft), maxLeft)
    val spaceAbove = anchor.top - gap - margin
    val above = spaceAbove >= panelHeight
    val top = if (above) {
        max(margin, anchor.top - gap - panelHeight)
    } else {
        min(window.height - margin - panelHeight, anchor.bottom + gap)
    }
    return FueCalloutPlacement(IntOffset(left, top), above)
}

/**
 * The popup a callout is drawn in: the web's portal to `document.body` — a
 * window of its own, so an open menu or a clipping card cannot cut it.
 */
internal class FueCalloutPositionProvider(
    private val gap: Int = 8,
    private val margin: Int = 8,
) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset = computeFueCalloutPlacement(
        anchor = anchorBounds,
        panelWidth = popupContentSize.width,
        panelHeight = popupContentSize.height,
        window = windowSize,
        gap = gap,
        margin = margin,
    ).offset
}

/**
 * The callout as a floating panel anchored to [anchor]'s box — the web's
 * portal to `document.body`, so an open menu or a clipping card cannot cut it.
 *
 * The window does not take focus: it is raised over a live field (the search
 * field keeps its caret and its keyboard), and the explainer is dismissed by
 * its own "Got it" or ✕ — the web's affirmative action, not by navigating away.
 */
@Composable
internal fun FueCalloutPopup(
    texts: FueCalloutTexts,
    tag: String? = null,
    content: @Composable () -> Unit,
) {
    Box {
        content()
        Popup(
            popupPositionProvider = FueCalloutPositionProvider(),
            onDismissRequest = texts.onDismiss,
            properties = PopupProperties(focusable = false),
        ) {
            FueCalloutCard(texts = texts, tag = tag)
        }
    }
}
