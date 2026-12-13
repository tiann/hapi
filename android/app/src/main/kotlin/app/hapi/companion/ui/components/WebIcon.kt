package app.hapi.companion.ui.components

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/**
 * One shape of a web icon: SVG path data in the icon's viewBox, painted as
 * the icon paints its shapes unless it says otherwise.
 */
internal class WebIconShape internal constructor(
    val path: String,
    val fill: Boolean?,
    val stroke: Boolean?,
    val strokeWidth: Float?,
    val cap: StrokeCap?,
    val join: StrokeJoin?,
    val alpha: Float,
    val fillAlpha: Float,
    val strokeAlpha: Float,
    val evenOdd: Boolean,
)

internal fun shape(
    path: String,
    fill: Boolean? = null,
    stroke: Boolean? = null,
    strokeWidth: Float? = null,
    cap: StrokeCap? = null,
    join: StrokeJoin? = null,
    alpha: Float = 1f,
    fillAlpha: Float = 1f,
    strokeAlpha: Float = 1f,
    evenOdd: Boolean = false,
) = WebIconShape(path, fill, stroke, strokeWidth, cap, join, alpha, fillAlpha, strokeAlpha, evenOdd)

/**
 * One of the web client's icons as data: what [HapiIcons] holds and
 * `HapiIconsParityTest` checks against the web. [viewport] is the viewBox's
 * side; [fill] and [stroke] say how the shapes are painted unless a shape
 * says otherwise ([stroke] is a width in viewBox units; null = not stroked),
 * in [cap] and [join] styles.
 */
internal class WebIconSpec internal constructor(
    val name: String,
    val viewport: Float,
    val fill: Boolean,
    val stroke: Float?,
    val cap: StrokeCap,
    val join: StrokeJoin,
    val shapes: Array<out WebIconShape>,
)

internal fun spec(
    name: String,
    viewport: Float = 24f,
    fill: Boolean = false,
    stroke: Float? = null,
    cap: StrokeCap = StrokeCap.Butt,
    join: StrokeJoin = StrokeJoin.Miter,
    shapes: Array<out WebIconShape>,
) = WebIconSpec(name, viewport, fill, stroke, cap, join, shapes)

/**
 * Builds [spec] as an `ImageVector`. Every paint is black: the `Icon` that
 * draws it supplies the color, as `currentColor` does on the web.
 */
internal fun webIcon(spec: WebIconSpec): ImageVector = ImageVector.Builder(
    name = spec.name,
    defaultWidth = spec.viewport.dp,
    defaultHeight = spec.viewport.dp,
    viewportWidth = spec.viewport,
    viewportHeight = spec.viewport,
).apply {
    spec.shapes.forEach { shape ->
        val painted = shape.fill ?: spec.fill
        val stroked = shape.stroke ?: (spec.stroke != null)
        addPath(
            pathData = addPathNodes(shape.path),
            pathFillType = if (shape.evenOdd) PathFillType.EvenOdd else PathFillType.NonZero,
            fill = if (painted) SolidColor(Color.Black) else null,
            fillAlpha = shape.alpha * shape.fillAlpha,
            stroke = if (stroked) SolidColor(Color.Black) else null,
            strokeAlpha = shape.alpha * shape.strokeAlpha,
            strokeLineWidth = shape.strokeWidth ?: spec.stroke ?: 0f,
            strokeLineCap = shape.cap ?: spec.cap,
            strokeLineJoin = shape.join ?: spec.join,
        )
    }
}.build()
