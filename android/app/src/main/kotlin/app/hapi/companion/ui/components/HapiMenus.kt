package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTokenSet
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.max

/**
 * The web client's menus, for the code that still draws with Material's.
 *
 * The web has two kinds, and both are one box: the canvas with a hairline
 * and 4px of padding inside it — so its first item starts 5px in — under a
 * shadow, centered on what it belongs to and never closer than 8px to an
 * edge of the screen: an action menu opens 8px under it, above it when there
 * is no room below (`useAnchoredMenu.ts`); a view menu 4px under (`mt-1`).
 *
 * - **An action menu** (`SessionActionMenu`, `GroupActionMenu`,
 *   `FileActionMenu`; [HapiActionMenu]) is 8px-cornered: a heading "More
 *   actions" at 10/15 semibold, then 40px rows 4px apart — 12px in on the
 *   left and 42 on the right, an 18px glyph in the hint color, the label at
 *   16/24 12px after it, 6px corners. What destroys is red.
 * - **A view menu** (`SessionListViewMenu`, the machine filter;
 *   [HapiDropdownMenu]) is 12px-cornered: sections named by a 12/16 semibold
 *   heading in the hint color, rows 36px tall — 10px in at the sides, 8px
 *   above and below — with a 16px slot for a check mark at the start, the
 *   label at 14/20, 8px corners; hairlines between sections, inset 12px.
 *
 * Both are [HapiMenuSurface] in a [Popup]; the surface can be composed on its
 * own, which is how the specimens show it.
 */
enum class HapiMenuKind { Actions, View }

/** An action menu's measures. */
object HapiActionMenuDefaults {
    val Shape = RoundedCornerShape(8.dp)
    val ItemShape = RoundedCornerShape(6.dp)
    val ItemPadding = PaddingValues(start = 12.dp, top = 8.dp, end = 42.dp, bottom = 8.dp)
    val ItemMinHeight: Dp = 40.dp
    val ItemIcon: Dp = 18.dp
    val ItemSpacing: Dp = 12.dp
    /** Between two rows of the menu (`gap-1`). */
    val RowGap: Dp = 4.dp
    val HeadingStyle: TextStyle = TextStyle(
        fontSize = 10.sp,
        lineHeight = 15.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 0.25.sp,
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
}

/** A view menu's measures. */
object HapiMenuDefaults {
    val Shape = RoundedCornerShape(12.dp)
    val ItemShape = RoundedCornerShape(8.dp)
    val ItemPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp)
    val ItemMinHeight: Dp = 36.dp
    /** The slot a check mark sits in, at the start of a row (`h-4 w-4`). */
    val ItemSlot: Dp = 16.dp
    /** The same slot in a row that can run to two lines (`h-5 w-4`). */
    val ItemSlotTall: Dp = 20.dp
    val ItemSpacing: Dp = 8.dp
    val HeadingStyle: TextStyle
        @Composable get() = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold)
}

/** The menu's box, as the web's: shadow, hairline, canvas, 4px of padding (the hairline laid out inside the shadow). */
@Composable
fun HapiMenuSurface(kind: HapiMenuKind, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val shape = if (kind == HapiMenuKind.Actions) HapiActionMenuDefaults.Shape else HapiMenuDefaults.Shape
    Column(
        // The tag comes first, so that the node it names is the whole box, its hairline included.
        modifier = modifier
            .testTag(if (kind == HapiMenuKind.Actions) "hapi-action-menu" else "hapi-view-menu")
            // `shadow-lg` for an action menu, `shadow-xl` for a view menu: Material's 8dp and 16dp are the nearest.
            .shadow(if (kind == HapiMenuKind.Actions) 8.dp else 16.dp, shape, clip = false)
            .clip(shape)
            .background(tokens.bg, shape)
            .border(1.dp, tokens.border, shape)
            // The hairline is part of the box: 1px of it, then the 4px of padding.
            .padding(1.dp)
            .padding(4.dp),
        content = content,
    )
}

/** What a menu is centered on: the composable that opens it, or a point of the window (a long-press). */
sealed interface HapiMenuAnchor {
    data object Here : HapiMenuAnchor
    /**
     * Pixels, in the window's coordinates. [startAligned]: the menu's left edge starts at the point, as the web's
     * `useAnchoredMenu` does with `align: 'start'` for a pointer; otherwise it is centered on the point.
     */
    data class Point(val x: Int, val y: Int, val startAligned: Boolean = false) : HapiMenuAnchor
}

/**
 * `useAnchoredMenu`: [gap] under the anchor (above it when there is no room
 * below), centered on it, never closer than [margin] to an edge of the window.
 */
internal class HapiMenuPositionProvider(
    private val anchor: HapiMenuAnchor,
    private val gap: Int,
    private val margin: Int,
) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val (anchorX, anchorY) = when (anchor) {
            HapiMenuAnchor.Here -> anchorBounds.center.x to anchorBounds.bottom
            is HapiMenuAnchor.Point -> anchor.x to anchor.y
        }
        val startAligned = anchor is HapiMenuAnchor.Point && anchor.startAligned
        val spaceBelow = windowSize.height - anchorY
        val spaceAbove = anchorY
        val openAbove = spaceBelow < popupContentSize.height + gap && spaceAbove > spaceBelow
        val top = if (openAbove) anchorY - popupContentSize.height - gap else anchorY + gap
        return IntOffset(
            x = (if (startAligned) anchorX else anchorX - popupContentSize.width / 2)
                .coerceIn(margin, max(margin, windowSize.width - popupContentSize.width - margin)),
            y = top.coerceIn(margin, max(margin, windowSize.height - popupContentSize.height - margin)),
        )
    }
}

/**
 * How a menu of [kind] is placed against [anchor]: [HapiMenuPositionProvider]
 * with the web's measures — 4px under a view menu (`mt-1`), 8px under an
 * action menu, and never closer than 8px to an edge of the screen, whatever
 * the gap.
 */
internal fun menuPositionProvider(kind: HapiMenuKind, anchor: HapiMenuAnchor, density: Density): PopupPositionProvider =
    HapiMenuPositionProvider(
        anchor,
        gap = with(density) { (if (kind == HapiMenuKind.Actions) 8.dp else 4.dp).roundToPx() },
        margin = with(density) { 8.dp.roundToPx() },
    )

/**
 * Where the popup this is composed in was placed from the top-left of the
 * window that opened it, in pixels — a menu knows where its own window is,
 * which is what a popup opened from inside it needs to place itself on the
 * screen. Null until the window is placed, and outside a menu.
 */
val LocalPopupWindowOffset: ProvidableCompositionLocal<IntOffset?> = compositionLocalOf { null }

/** A provider that also tells where it put the popup and whether it opened above its anchor. */
private class RecordingPositionProvider(
    private val delegate: PopupPositionProvider,
    private val onPlaced: (IntOffset, Boolean) -> Unit,
) : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset =
        delegate.calculatePosition(anchorBounds, windowSize, layoutDirection, popupContentSize).also { pos ->
            onPlaced(pos, pos.y + popupContentSize.height <= anchorBounds.top)
        }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun HapiMenuPopup(
    kind: HapiMenuKind,
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    anchor: HapiMenuAnchor,
    modifier: Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    if (!expanded) return
    // `max-h-[calc(100dvh-…-16px)]`: what is left of the screen inside the 8px margins and the gap.
    val configuration = LocalConfiguration.current
    val maxHeight = (configuration.screenHeightDp - 24).dp
    // `w-max max-w-[calc(100vw-16px)]`: as wide as its widest row asks for, and never wider than the screen less 8px at either side.
    val maxWidth = (configuration.screenWidthDp - 16).dp
    // Where this menu's window ends up, for a popup opened from inside it.
    val windowOffset = remember { mutableStateOf<IntOffset?>(null) }
    val openedAbove = remember { mutableStateOf(false) }
    val density = LocalDensity.current
    val provider = remember(kind, anchor, density) {
        RecordingPositionProvider(menuPositionProvider(kind, anchor, density)) { pos, above ->
            windowOffset.value = pos
            openedAbove.value = above
        }
    }
    Popup(
        onDismissRequest = onDismissRequest,
        properties = PopupProperties(focusable = true, excludeFromSystemGesture = true),
        popupPositionProvider = provider,
    ) {
        CompositionLocalProvider(LocalPopupWindowOffset provides windowOffset.value) {
            // iOS-style spring scale from the anchor edge; no opacity fade.
            val scale = rememberIosPopupScale(initialScale = 0.92f)
            val pivotY = if (openedAbove.value) 1f else 0f
            Box(Modifier.widthIn(max = maxWidth).width(IntrinsicSize.Max)) {
                HapiMenuSurface(
                    kind,
                    modifier.graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                        transformOrigin = TransformOrigin(0.5f, pivotY)
                    },
                ) {
                    Column(Modifier.heightIn(max = maxHeight).verticalScroll(rememberScrollState(0)), content = content)
                }
            }
        }
    }
}

/**
 * The color of a view menu row's label: red when it destroys, the link color
 * when it is the chosen one (`checked ? 'text-[var(--app-link)]' :
 * 'text-[var(--app-fg)]'`), the foreground otherwise. In the default light
 * and dark themes the link color is the foreground; in OLED and the presets
 * it is its own color, which is what tells them apart.
 */
internal fun menuLabelColor(checked: Boolean?, destructive: Boolean, tokens: HapiTokenSet): Color = when {
    destructive -> HapiPalette.red500
    checked == true -> tokens.link
    else -> tokens.fg
}

// ---------------------------------------------------------------- view menus --

/**
 * A view menu ([HapiMenuKind.View]) opened by the composable that calls this:
 * centered under it. [content] is rows: [HapiMenuItem], [HapiMenuHeading],
 * [HapiMenuSeparator].
 */
@Composable
fun HapiDropdownMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.View, expanded, onDismissRequest, HapiMenuAnchor.Here, modifier, content)

/** An action menu ([HapiMenuKind.Actions]) opened by the composable that calls this: centered under it. */
@Composable
fun HapiActionMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.Actions, expanded, onDismissRequest, HapiMenuAnchor.Here, modifier, content)

/** An action menu opened at a point that was long-pressed ([anchor], pixels in the window's coordinates). */
@Composable
fun HapiActionMenuAt(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    anchor: HapiMenuAnchor.Point,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) = HapiMenuPopup(HapiMenuKind.Actions, expanded, onDismissRequest, anchor, modifier, content)

/** A section's name in a view menu (`SectionLabel`): `px-3 pb-1 pt-2 text-xs font-semibold`, in the hint color. */
@Composable
fun HapiMenuHeading(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = HapiMenuDefaults.HeadingStyle,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 4.dp),
    )
}

/** The hairline between two sections of a view menu (`mx-3 my-1 h-px`). */
@Composable
fun HapiMenuSeparator(modifier: Modifier = Modifier) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(MaterialTheme.hapiTokens.divider).then(modifier))
    }
}

/**
 * One row of a view menu (`MenuRow`): 36px tall, 10px in at the sides, 8px
 * above and below, 8px corners. A row that chooses ([checked] not null)
 * always starts with a 16px slot holding a check mark when it is the chosen
 * one, so every label of the section lines up — and is then in the link
 * color, the check too; [leadingIcon] is drawn in that slot instead when the
 * row does not choose. [trailingIcon] ends the row. A row that destroys
 * ([destructive]) is red.
 */
@Composable
fun HapiMenuItem(
    text: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean? = null,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
    enabled: Boolean = true,
    destructive: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val color = menuLabelColor(checked, destructive, tokens)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(HapiMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) {
                if (!enabled) disabled()
                if (checked != null) this.selected = checked
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        if (checked != null || leadingIcon != null) {
            Box(Modifier.size(HapiMenuDefaults.ItemSlot), contentAlignment = Alignment.Center) {
                when {
                    checked == true -> Icon(
                        imageVector = HapiIcons.Check,
                        contentDescription = null,
                        tint = color,
                        modifier = Modifier.size(16.dp),
                    )
                    // A row that is not the chosen one keeps the slot empty.
                    checked == false -> Unit
                    else -> CompositionLocalProvider(LocalContentColor provides hint) { leadingIcon?.invoke() }
                }
            }
        }
        // One line of 14/20: the label's box is 20px tall whatever its script's font.
        Box(Modifier.weight(1f, fill = false)) {
            CompositionLocalProvider(
                LocalContentColor provides if (enabled) color else color.copy(alpha = 0.38f),
                LocalTextStyle provides MaterialTheme.typography.bodyMedium,
            ) { text() }
        }
        trailingIcon?.let {
            Box(Modifier.size(HapiMenuDefaults.ItemSlot), contentAlignment = Alignment.Center) {
                CompositionLocalProvider(LocalContentColor provides hint) { it() }
            }
        }
    }
}

/**
 * One row of a view menu with a line of detail under its label — the machine
 * rows of the web's filter menu (`MachineFilterMenuRow`). As [HapiMenuItem],
 * with [label] at 14/20 and [detail] at 12/16 in the hint color 2px under it;
 * the check slot is 20px tall and everything sits at the top of the row. A
 * chosen row's check mark is in the link color; its label is like the others.
 */
@Composable
fun HapiMenuDetailItem(
    label: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean? = null,
    detail: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(HapiMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) { if (checked != null) this.selected = checked },
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        Box(
            Modifier.size(HapiMenuDefaults.ItemSlot, HapiMenuDefaults.ItemSlotTall),
            contentAlignment = Alignment.Center,
        ) {
            if (checked == true) {
                Icon(
                    imageVector = HapiIcons.Check,
                    contentDescription = null,
                    tint = tokens.link,
                    modifier = Modifier.size(HapiMenuDefaults.ItemSlot),
                )
            }
        }
        Column(Modifier.weight(1f)) {
            CompositionLocalProvider(
                LocalContentColor provides tokens.fg,
                LocalTextStyle provides MaterialTheme.typography.bodyMedium,
            ) {
                Box(Modifier) { label() }
            }
            if (detail != null) {
                Box(Modifier.padding(top = 2.dp)) {
                    CompositionLocalProvider(
                        LocalContentColor provides MaterialTheme.hapi.hint,
                        LocalTextStyle provides MaterialTheme.typography.bodySmall,
                    ) { detail() }
                }
            }
        }
    }
}

/**
 * The date row of the web's filter menu (`SessionDateFilterMenuRow`): a
 * check mark while a range is set ([checked]), then [label] and a 12px
 * chevron in the hint color — the label in the link color while a range is
 * set — with 8px in at the right instead of 10.
 */
@Composable
fun HapiMenuDateRow(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    checked: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiMenuDefaults.ItemShape)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = HapiMenuDefaults.ItemMinHeight)
            .padding(start = 10.dp, top = 8.dp, end = 8.dp, bottom = 8.dp)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiMenuDefaults.ItemSpacing),
    ) {
        Box(
            Modifier.size(HapiMenuDefaults.ItemSlot, HapiMenuDefaults.ItemSlotTall),
            contentAlignment = Alignment.Center,
        ) {
            if (checked) {
                Icon(
                    imageVector = HapiIcons.Check,
                    contentDescription = null,
                    tint = tokens.link,
                    modifier = Modifier.size(HapiMenuDefaults.ItemSlot),
                )
            }
        }
        Row(
            modifier = Modifier.weight(1f, fill = false),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(Modifier) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (checked) tokens.link else tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(
                imageVector = HapiIcons.DateChevron,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(12.dp),
            )
        }
    }
}

// -------------------------------------------------------------- action menus --

/** The heading of an action menu: `px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide`, in the hint color. */
@Composable
fun HapiActionMenuHeading(modifier: Modifier = Modifier, text: String = stringResource(R.string.session_more_actions)) {
    Text(
        text = text.uppercase(),
        style = HapiActionMenuDefaults.HeadingStyle,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

/**
 * One row of an action menu: 40px tall, 12px in on the left and 42 on the
 * right, 6px corners; an 18px [icon] in the hint color, the label at 16/24
 * 12px after it. A row that destroys ([destructive]) is red, icon included;
 * one that cannot be used is at half strength, with [hint] under it
 * (`MenuHint`: 14px in the hint color, 12px in, 8px under).
 */
@Composable
fun HapiActionMenuItem(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    destructive: Boolean = false,
    enabled: Boolean = true,
    hint: String? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val tint = if (destructive) HapiPalette.red500 else tokens.fg
    val glyphTint = if (destructive) HapiPalette.red500 else MaterialTheme.hapi.hint
    Column(modifier.fillMaxWidth().let { if (enabled) it else it.alpha(0.5f) }) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(HapiActionMenuDefaults.ItemShape)
                .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
                .heightIn(min = HapiActionMenuDefaults.ItemMinHeight)
                .padding(HapiActionMenuDefaults.ItemPadding)
                .semantics(mergeDescendants = true) { if (!enabled) disabled() },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(HapiActionMenuDefaults.ItemSpacing),
        ) {
            Box(Modifier.size(HapiActionMenuDefaults.ItemIcon), contentAlignment = Alignment.Center) {
                if (icon != null) {
                    Icon(imageVector = icon, contentDescription = null, tint = glyphTint, modifier = Modifier.size(HapiActionMenuDefaults.ItemIcon))
                }
            }
            Text(
                text = text,
                style = MaterialTheme.typography.bodyLarge,
                color = tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            trailing?.invoke()
        }
        if (hint != null) {
            Text(
                text = hint,
                style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 19.5.sp),
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp).widthIn(max = 288.dp),
            )
        }
    }
}

/**
 * One row of an action menu whose label is not a plain string — as
 * [HapiActionMenuItem], with [text] composed by the caller; [icon] goes in
 * the 18px slot (empty when null, so labels still line up).
 */
@Composable
fun HapiActionMenuRow(
    text: @Composable () -> Unit,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    icon: (@Composable () -> Unit)? = null,
    destructive: Boolean = false,
    enabled: Boolean = true,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val color = if (destructive) HapiPalette.red500 else tokens.fg
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(HapiActionMenuDefaults.ItemShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .let { if (enabled) it else it.alpha(0.5f) }
            .heightIn(min = HapiActionMenuDefaults.ItemMinHeight)
            .padding(HapiActionMenuDefaults.ItemPadding)
            .semantics(mergeDescendants = true) { if (!enabled) disabled() },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(HapiActionMenuDefaults.ItemSpacing),
    ) {
        Box(Modifier.size(HapiActionMenuDefaults.ItemIcon), contentAlignment = Alignment.Center) {
            if (icon != null) CompositionLocalProvider(LocalContentColor provides hint) { icon() }
        }
        Box(Modifier.weight(1f, fill = false)) {
            CompositionLocalProvider(
                LocalContentColor provides if (enabled) color else color.copy(alpha = 0.38f),
                LocalTextStyle provides MaterialTheme.typography.bodyLarge,
            ) { text() }
        }
    }
}

/** Rows of an action menu are 4px apart (`gap-1`); put this between two. */
@Composable
fun HapiActionMenuGap() {
    Spacer(Modifier.height(HapiActionMenuDefaults.RowGap))
}
