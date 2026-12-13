package app.hapi.companion.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.ParentDataModifier
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/** What an item tells the [FlexRow] about itself. */
@Stable
internal interface FlexRowScope {
    /** `flex-shrink: 0`: keep the full width even when the row overflows. */
    @Stable
    fun Modifier.noShrink(): Modifier

    /** `margin-left: auto`: start after whatever width is left over. */
    @Stable
    fun Modifier.autoStart(): Modifier
}

internal object FlexRowScopeImpl : FlexRowScope {
    @Stable
    override fun Modifier.noShrink(): Modifier = then(FlexRowParentData(shrink = false))

    @Stable
    override fun Modifier.autoStart(): Modifier = then(FlexRowParentData(autoStart = true))
}

internal data class FlexRowParentData(
    val shrink: Boolean = true,
    val autoStart: Boolean = false,
) : ParentDataModifier {
    // Both of an item's marks survive when it carries two (`noShrink().autoStart()`).
    override fun Density.modifyParentData(parentData: Any?): Any {
        val before = parentData as? FlexRowParentData ?: return this@FlexRowParentData
        return FlexRowParentData(shrink = before.shrink && shrink, autoStart = before.autoStart || autoStart)
    }
}

/**
 * A row laid out the way a CSS `display: flex` row is when its width is
 * narrower than its items: every item gets the width its text needs, and when
 * they do not fit, the items that may shrink (the text) give up width in
 * proportion to their size, down to the width of their longest word, while the
 * rest keep theirs. A plain `Row` instead squeezes whatever comes last into a
 * sliver — a time becomes a column of single digits.
 *
 * Items are centred on the row's cross axis (`align-items: center`) and sit
 * [gap] apart. By default the row is only as wide as its items (`w-fit`) and
 * never wider than its constraints; with [fill] it takes the whole width, and
 * the width left over goes in front of an item marked [FlexRowScope.autoStart]
 * (`margin-left: auto`).
 *
 * Every item must know its intrinsic widths, as text and icons do.
 */
@Composable
internal inline fun FlexRow(
    modifier: Modifier = Modifier,
    gap: Dp = 0.dp,
    fill: Boolean = false,
    content: @Composable FlexRowScope.() -> Unit,
) {
    Layout(
        modifier = modifier,
        content = { with(FlexRowScopeImpl) { content() } },
    ) { measurables, constraints -> flexRow(measurables, gap, fill, constraints) }
}

/**
 * The web's `mx-auto w-fit max-w-[92%]`: [content] centred in the space it is
 * given, as wide as it needs to be and at most [fraction] of that width.
 */
@Composable
internal inline fun FitCentered(
    modifier: Modifier = Modifier,
    fraction: Float = 0.92f,
    content: @Composable () -> Unit,
) {
    Layout(
        modifier = modifier,
        content = { content() },
    ) { measurables, constraints ->
        val cap = if (constraints.hasBoundedWidth) (constraints.maxWidth * fraction).toInt() else Constraints.Infinity
        val placeable = measurables.single().measure(
            Constraints(minWidth = 0, maxWidth = cap, minHeight = 0, maxHeight = constraints.maxHeight),
        )
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else placeable.width
        val height = placeable.height.coerceIn(constraints.minHeight, if (constraints.hasBoundedHeight) constraints.maxHeight else placeable.height)
        layout(width, height) {
            placeable.place((width - placeable.width) / 2, (height - placeable.height) / 2)
        }
    }
}

/**
 * One row's measure (CSS Flexible Box Layout §9.7, for a row of `flex: 0 1
 * auto` items in a single line): each item's base size is its unwrapped
 * width; while the row overflows, the shrinkable items give up the overflow in
 * proportion to `shrink × size`, an item stopping at its min-content width
 * (its longest word) and leaving the rest to the others.
 */
internal fun MeasureScope.flexRow(
    measurables: List<Measurable>,
    gap: Dp,
    fill: Boolean,
    constraints: Constraints,
): MeasureResult {
    val n = measurables.size
    val gapPx = gap.roundToPx()
    val shrink = BooleanArray(n) { (measurables[it].parentData as? FlexRowParentData)?.shrink ?: true }
    val autoStart = BooleanArray(n) { (measurables[it].parentData as? FlexRowParentData)?.autoStart ?: false }
    val base = IntArray(n) { measurables[it].maxIntrinsicWidth(Constraints.Infinity) }
    val longestWord = IntArray(n) { measurables[it].minIntrinsicWidth(Constraints.Infinity) }
    val gaps = gapPx * (n - 1).coerceAtLeast(0)
    val width = if (fill && constraints.hasBoundedWidth) constraints.maxWidth else (base.sum() + gaps).coerceAtMost(constraints.maxWidth)
    val room = if (constraints.hasBoundedWidth) (constraints.maxWidth - gaps).coerceAtLeast(0) else Int.MAX_VALUE
    val size = base.copyOf()
    val loose = (0 until n).filter { shrink[it] }.toMutableSet()
    while (size.sum() > room) {
        loose.removeAll { size[it] <= 0 }
        if (loose.isEmpty()) break
        val scaled = loose.fold(0.0) { acc, i -> acc + size[i] }
        val missing = room - size.sum() // negative
        val target = IntArray(n) { i ->
            if (i in loose) (size[i] + missing * size[i] / scaled).roundToInt() else size[i]
        }
        var froze = false
        for (i in loose.toList()) {
            if (target[i] < longestWord[i]) {
                size[i] = longestWord[i]
                loose.remove(i)
                froze = true
            }
        }
        if (!froze) for (i in loose) size[i] = target[i]
    }
    val placeables = measurables.mapIndexed { i, m ->
        m.measure(Constraints.fixedWidth(size[i].coerceAtLeast(0)).copy(minHeight = 0, maxHeight = constraints.maxHeight))
    }
    val content = placeables.maxOf { it.height }
    val height = content.coerceIn(constraints.minHeight, if (constraints.hasBoundedHeight) constraints.maxHeight else content)
    val spare = (width - size.sum() - gaps).coerceAtLeast(0) / autoStart.count { it }.coerceAtLeast(1)
    return layout(width, height) {
        var x = 0
        for (i in 0 until n) {
            if (autoStart[i]) x += spare
            val p = placeables[i]
            p.place(x, (height - p.height) / 2)
            x += p.width + gapPx
        }
    }
}
