package app.hapi.companion.ui.components

import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.takeOrElse
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFontFamilyResolver
import androidx.compose.ui.layout.AlignmentLine
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.LastBaseline
import androidx.compose.ui.layout.LayoutModifier
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.LineHeightStyle.Alignment
import androidx.compose.ui.text.style.LineHeightStyle.Mode
import androidx.compose.ui.text.style.LineHeightStyle.Trim
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.TextUnitType
import androidx.compose.ui.unit.isSpecified
import androidx.compose.ui.unit.sp
import kotlin.math.ceil
import app.hapi.companion.ui.theme.LocalLineBoxes

/**
 * Material's `Text`, laid out the way a browser lays out a `line-height`.
 *
 * A browser sizes a line box from the first font of the element and the
 * `line-height`, and lets a glyph that came from another font — Chinese, an
 * arrow, an emoji — overflow that box. Android sizes it from the tallest font
 * any run of the line used, and Compose always asks for that (its
 * `fallbackLineSpacing` is `true` in every version up to 1.11; `Mode.Fixed`
 * only spreads the lines evenly and then pads the paragraph back so the tall
 * font is not clipped). So a 12/16 line was 16 with Latin text and 18 with one
 * Chinese character in it.
 *
 * Here the paragraph is first laid out with whole, fixed line boxes, and then
 * put where it would be if the same text were nothing but Latin letters in the
 * same style: its first baseline where theirs is, and as tall as theirs. The
 * Latin reference is measured once per style (one line and two lines; longer
 * paragraphs repeat the two-line step).
 *
 * Text is left alone when the rule does not apply to it: no `line-height`, a
 * style that includes the font padding, or spans that change a font, a size or
 * a line height.
 */
@Composable
fun Text(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontSize: TextUnit = TextUnit.Unspecified,
    fontStyle: FontStyle? = null,
    fontWeight: FontWeight? = null,
    fontFamily: FontFamily? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    textDecoration: TextDecoration? = null,
    textAlign: TextAlign? = null,
    lineHeight: TextUnit = TextUnit.Unspecified,
    overflow: TextOverflow = TextOverflow.Clip,
    softWrap: Boolean = true,
    maxLines: Int = Int.MAX_VALUE,
    minLines: Int = 1,
    onTextLayout: ((TextLayoutResult) -> Unit)? = null,
    style: TextStyle = LocalTextStyle.current,
) {
    LineBoxText(
        text = AnnotatedString(text),
        modifier = modifier,
        color = color,
        fontSize = fontSize,
        fontStyle = fontStyle,
        fontWeight = fontWeight,
        fontFamily = fontFamily,
        letterSpacing = letterSpacing,
        textDecoration = textDecoration,
        textAlign = textAlign,
        lineHeight = lineHeight,
        overflow = overflow,
        softWrap = softWrap,
        maxLines = maxLines,
        minLines = minLines,
        inlineContent = emptyMap(),
        onTextLayout = onTextLayout,
        style = style,
    )
}

/** [Text] without `minLines`, as Material's overload without it. */
@Composable
fun Text(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontSize: TextUnit = TextUnit.Unspecified,
    fontStyle: FontStyle? = null,
    fontWeight: FontWeight? = null,
    fontFamily: FontFamily? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    textDecoration: TextDecoration? = null,
    textAlign: TextAlign? = null,
    lineHeight: TextUnit = TextUnit.Unspecified,
    overflow: TextOverflow = TextOverflow.Clip,
    softWrap: Boolean = true,
    maxLines: Int = Int.MAX_VALUE,
    onTextLayout: (TextLayoutResult) -> Unit = {},
    style: TextStyle = LocalTextStyle.current,
) {
    Text(
        text = text,
        modifier = modifier,
        color = color,
        fontSize = fontSize,
        fontStyle = fontStyle,
        fontWeight = fontWeight,
        fontFamily = fontFamily,
        letterSpacing = letterSpacing,
        textDecoration = textDecoration,
        textAlign = textAlign,
        lineHeight = lineHeight,
        overflow = overflow,
        softWrap = softWrap,
        maxLines = maxLines,
        minLines = 1,
        onTextLayout = onTextLayout,
        style = style,
    )
}

/** [Text] for a styled string; [inlineContent] is as in Material's overload. */
@Composable
fun Text(
    text: AnnotatedString,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontSize: TextUnit = TextUnit.Unspecified,
    fontStyle: FontStyle? = null,
    fontWeight: FontWeight? = null,
    fontFamily: FontFamily? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    textDecoration: TextDecoration? = null,
    textAlign: TextAlign? = null,
    lineHeight: TextUnit = TextUnit.Unspecified,
    overflow: TextOverflow = TextOverflow.Clip,
    softWrap: Boolean = true,
    maxLines: Int = Int.MAX_VALUE,
    minLines: Int = 1,
    inlineContent: Map<String, InlineTextContent> = mapOf(),
    onTextLayout: (TextLayoutResult) -> Unit = {},
    style: TextStyle = LocalTextStyle.current,
) {
    LineBoxText(
        text = text,
        modifier = modifier,
        color = color,
        fontSize = fontSize,
        fontStyle = fontStyle,
        fontWeight = fontWeight,
        fontFamily = fontFamily,
        letterSpacing = letterSpacing,
        textDecoration = textDecoration,
        textAlign = textAlign,
        lineHeight = lineHeight,
        overflow = overflow,
        softWrap = softWrap,
        maxLines = maxLines,
        minLines = minLines,
        inlineContent = inlineContent,
        onTextLayout = onTextLayout,
        style = style,
    )
}

/** [Text] for a styled string without `minLines`, as Material's overload without it. */
@Composable
fun Text(
    text: AnnotatedString,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontSize: TextUnit = TextUnit.Unspecified,
    fontStyle: FontStyle? = null,
    fontWeight: FontWeight? = null,
    fontFamily: FontFamily? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    textDecoration: TextDecoration? = null,
    textAlign: TextAlign? = null,
    lineHeight: TextUnit = TextUnit.Unspecified,
    overflow: TextOverflow = TextOverflow.Clip,
    softWrap: Boolean = true,
    maxLines: Int = Int.MAX_VALUE,
    inlineContent: Map<String, InlineTextContent> = mapOf(),
    onTextLayout: (TextLayoutResult) -> Unit = {},
    style: TextStyle = LocalTextStyle.current,
) {
    Text(
        text = text,
        modifier = modifier,
        color = color,
        fontSize = fontSize,
        fontStyle = fontStyle,
        fontWeight = fontWeight,
        fontFamily = fontFamily,
        letterSpacing = letterSpacing,
        textDecoration = textDecoration,
        textAlign = textAlign,
        lineHeight = lineHeight,
        overflow = overflow,
        softWrap = softWrap,
        maxLines = maxLines,
        minLines = 1,
        inlineContent = inlineContent,
        onTextLayout = onTextLayout,
        style = style,
    )
}

/** For undecorated native-placement text: do not allocate an annotated paragraph just to draw a string. */
@Composable
internal fun NativePlainText(
    text: String,
    style: TextStyle,
    modifier: Modifier = Modifier,
    onTextLayout: ((TextLayoutResult) -> Unit)? = null,
) {
    val color = style.color.takeOrElse { LocalContentColor.current }
    BasicText(text = text, modifier = modifier, style = style.merge(color = color), onTextLayout = onTextLayout)
}

@Composable
private fun LineBoxText(
    text: AnnotatedString,
    modifier: Modifier,
    color: Color,
    fontSize: TextUnit,
    fontStyle: FontStyle?,
    fontWeight: FontWeight?,
    fontFamily: FontFamily?,
    letterSpacing: TextUnit,
    textDecoration: TextDecoration?,
    textAlign: TextAlign?,
    lineHeight: TextUnit,
    overflow: TextOverflow,
    softWrap: Boolean,
    maxLines: Int,
    minLines: Int,
    inlineContent: Map<String, InlineTextContent>,
    onTextLayout: ((TextLayoutResult) -> Unit)?,
    style: TextStyle,
) {
    // Resolved the way Material's own `Text` resolves it.
    val textColor = color.takeOrElse { style.color.takeOrElse { LocalContentColor.current } }
    val resolved = style.merge(
        color = textColor,
        fontSize = fontSize,
        fontWeight = fontWeight,
        textAlign = textAlign ?: TextAlign.Unspecified,
        lineHeight = lineHeight,
        fontFamily = fontFamily,
        textDecoration = textDecoration,
        fontStyle = fontStyle,
        letterSpacing = letterSpacing,
    )
    if (LocalNativeTextPlacement.current) {
        BasicText(
            text = text,
            modifier = modifier,
            style = resolved,
            onTextLayout = onTextLayout ?: {},
            overflow = overflow,
            softWrap = softWrap,
            maxLines = maxLines,
            minLines = minLines,
            inlineContent = inlineContent,
        )
        return
    }
    val measurer = LocalLineBoxes.current ?: rememberTextMeasurer()
    // Measured as this text is laid out: the composition can give a part of it
    // another density or font scale, or resolve fonts another way.
    val density = LocalDensity.current
    val fonts = LocalFontFamilyResolver.current
    val boxes =
        remember(resolved, measurer, density, fonts) { LineBoxes.forStyle(resolved, measurer, density, fonts) }
    val applies = boxes != null && inlineContent.isEmpty() && text.spansKeepTheLineHeight()
    val holder = if (applies) remember { TextLayoutHolder() } else null
    val lineBox = remember(boxes, holder) {
        if (boxes != null && holder != null) LineBoxesModifier(boxes, holder) else null
    }
    lineBox?.observer = LocalLineBoxesObserver.current
    lineBox?.observedAs = LocalLineBoxesObservedAs.current

    BasicText(
        text = text,
        modifier = if (lineBox != null) modifier.then(InsideLineBoxes).then(lineBox) else modifier,
        style = if (boxes != null && holder != null) boxes.laidOutStyle else resolved,
        onTextLayout = if (holder == null) {
            onTextLayout ?: {}
        } else if (onTextLayout == null) {
            { result -> holder.result = result }
        } else {
            { result ->
                holder.result = result
                onTextLayout(result)
            }
        },
        overflow = overflow,
        softWrap = softWrap,
        maxLines = maxLines,
        minLines = minLines,
        inlineContent = inlineContent,
    )
}

/**
 * What a paragraph of Latin letters comes to in one text style — the reference
 * every text in that style is put where. Two paragraphs of `x`s are measured
 * the first time they are needed: one of one line, and one that wraps onto a
 * second. Each is measured in the style the text asked for ([asked]) and in
 * the same style with whole, fixed line boxes ([laidOutStyle]), which is what
 * the real text is laid out with.
 */
@Stable
private class LineBoxes(
    private val asked: TextStyle,
    val laidOutStyle: TextStyle,
    private val measurer: TextMeasurer,
    /** The style's `line-height` in px, as Compose ceils it. */
    private val linePx: Int,
    private val density: Density,
    private val fonts: FontFamily.Resolver,
) {
    /** Paragraphs of one line and of two, in one style. */
    private class Reference(val one: TextLayoutResult, val two: TextLayoutResult) {
        val oneHeight get() = one.size.height
        val oneBaseline get() = one.getLineBaseline(0).toInt()

        /** The box of a first line that is not also the last: where the next line starts. */
        val firstBox get() = two.getLineTop(1).toInt()
        val step get() = two.getLineBaseline(1).toInt() - two.getLineBaseline(0).toInt()
        val firstBaseline get() = two.getLineBaseline(0).toInt()

        /** The box of a last line that is not also the first. */
        val lastBox get() = two.size.height - firstBox

        fun heightOf(lines: Int): Int =
            if (lines <= 1) oneHeight else firstBox + (lines - 2) * step + lastBox
    }

    private var measured: Pair<Reference, Reference>? = null

    /** The references in the asked style and in the laid-out one. */
    private fun reference(): Pair<Reference, Reference> {
        measured?.let { return it }
        val one = AnnotatedString("x")
        val two = AnnotatedString("x x")
        fun inStyle(style: TextStyle): Reference {
            val single = measurer.measure(one, style, density = density, fontFamilyResolver = fonts)
            // As wide as one letter: the second word of `two` has to wrap.
            val wrapped =
                measurer.measure(
                    two, style,
                    constraints = Constraints(maxWidth = single.size.width),
                    density = density,
                    fontFamilyResolver = fonts,
                )
            return Reference(single, wrapped)
        }
        return (inStyle(asked) to inStyle(laidOutStyle)).also { measured = it }
    }

    /**
     * How far down to put the laid-out text and how tall it then is: where the
     * same text would sit if every glyph of it came from the style's own font.
     * `null` when it already sits there.
     */
    fun place(result: TextLayoutResult): Placement? {
        val lines = result.lineCount
        if (lines <= 0) return null
        val (asked, fixed) = reference()
        // Whichever of the two says where Latin text sits: they step the same
        // unless the style trims a line, and then the asked style is the truth.
        val use = if (asked.step == fixed.step) asked else fixed
        if (lines > 1 && use.two.lineCount < 2) return null
        val baseline = result.getLineBaseline(0).toInt()

        if (lines == 1 && use.oneHeight > linePx) {
            // A line-height under the font's own height, for one line: the
            // font's box is centred on the line and the text is that tall, as
            // a `leading-none` line boxes on the web. Nothing in Compose makes
            // a line shorter than its font.
            val top = (linePx - use.oneHeight) / 2 + use.oneBaseline - baseline
            return if (top == 0 && linePx == result.size.height) null else Placement(top, linePx)
        }

        // The style trims the first line of the text and the last one, whatever
        // paragraphs there are between them: every line steps by the same amount.
        val top = (if (lines == 1) use.oneBaseline else use.firstBaseline) - baseline
        val height = use.heightOf(lines)
        if (top == 0 && height == result.size.height) return null
        return Placement(top, height)
    }

    /**
     * The height a text gets whose laid-out box is [raw] px tall — the guess an
     * intrinsic measurement needs, from the lines that height comes to.
     */
    fun intrinsicHeight(raw: Int): Int {
        val (asked, fixed) = reference()
        val step = fixed.step
        if (step <= 0) return raw
        val lines = ((raw + step / 2) / step).coerceAtLeast(1)
        val use = if (asked.step == fixed.step) asked else fixed
        return if (lines == 1 && use.oneHeight > linePx) linePx else use.heightOf(lines)
    }

    companion object {
        /**
         * [style] and its references, or `null` when the rule does not apply to
         * it. The reference is measured without what cannot move a line — its
         * colour, its background, how it is drawn — so that texts that differ
         * only in those share one reference.
         */
        fun forStyle(
            style: TextStyle,
            measurer: TextMeasurer,
            density: Density,
            fonts: FontFamily.Resolver,
        ): LineBoxes? {
            val lineHeight = style.lineHeight
            if (!lineHeight.isSpecified || lineHeight.value <= 0f) return null
            if (style.platformStyle?.paragraphStyle?.includeFontPadding == true) return null
            val asked =
                style.copy(
                    color = Color.Unspecified,
                    background = Color.Unspecified,
                    drawStyle = null,
                    shadow = null,
                )
            val laidOut =
                style.copy(
                    lineHeightStyle = LineHeightStyle(
                        alignment = style.lineHeightStyle?.alignment ?: Alignment.Proportional,
                        mode = Mode.Fixed,
                        trim = Trim.None,
                    ),
                )
            // `em` lines are so much of the font's size, which is the style's own.
            val fontSizePx =
                style.fontSize.takeIf { it.isSpecified && it.type == TextUnitType.Sp }?.let { with(density) { it.toPx() } }
                    ?: with(density) { 16.sp.toPx() }
            val linePx =
                ceil(
                    if (lineHeight.type == TextUnitType.Sp) with(density) { lineHeight.toPx() } else lineHeight.value * fontSizePx,
                ).toInt()
            return LineBoxes(asked, laidOut, measurer, linePx, density, fonts)
        }
    }
}

/** Keep Compose in charge of both measurement and glyph placement for opt-in text surfaces. */
internal val LocalNativeTextPlacement = compositionLocalOf { false }

/** Where a text's paragraphs go: [top] px down from the text's top, [height] px tall. */
internal class Placement(val top: Int, val height: Int)

/**
 * An empty semantic marker ahead of the line boxes. What reads a text's box —
 * the accessibility services, the tests — is told it where the text's own
 * semantics are, which is after the paragraphs were moved and still the size
 * they were laid out at; this puts that place before, where the box is the
 * one the caller sees.
 */
private val InsideLineBoxes = Modifier.semantics { }

/**
 * While a test listens, told where each text puts its paragraphs: the test
 * names the texts with [LocalLineBoxesObservedAs]. `null` the rest of the time.
 */
internal val LocalLineBoxesObserver = compositionLocalOf<((Any?, Placement) -> Unit)?> { null }
internal val LocalLineBoxesObservedAs = compositionLocalOf<Any?> { null }

/** The laid-out text of one composable, written in the measure pass that reads it. */
@Stable
private class TextLayoutHolder {
    var result: TextLayoutResult? = null
}

private class LineBoxesModifier(
    private val boxes: LineBoxes,
    private val holder: TextLayoutHolder,
) : LayoutModifier {
    var observer: ((Any?, Placement) -> Unit)? = null
    var observedAs: Any? = null

    override fun MeasureScope.measure(measurable: Measurable, constraints: Constraints): MeasureResult {
        val placeable = measurable.measure(constraints)
        val result = holder.result
        val placement = result?.let(boxes::place)
        if (result == null || placement == null) {
            return layout(placeable.width, placeable.height, baselines(placeable, 0)) {
                placeable.placeRelative(0, 0)
            }
        }
        observer?.invoke(observedAs, placement)
        // Given a height of its own, the text keeps it and only moves.
        val height = if (placeable.height != result.size.height) placeable.height else placement.height
        return layout(placeable.width, height, baselines(placeable, placement.top)) {
            placeable.placeRelative(0, placement.top)
        }
    }

    override fun IntrinsicMeasureScope.minIntrinsicHeight(measurable: IntrinsicMeasurable, width: Int): Int =
        boxes.intrinsicHeight(measurable.minIntrinsicHeight(width))

    override fun IntrinsicMeasureScope.maxIntrinsicHeight(measurable: IntrinsicMeasurable, width: Int): Int =
        boxes.intrinsicHeight(measurable.maxIntrinsicHeight(width))

    /** The text's baselines, as far down as its paragraphs are put. */
    private fun baselines(placeable: Placeable, top: Int): Map<AlignmentLine, Int> =
        listOf(FirstBaseline, LastBaseline)
            .filter { placeable[it] != AlignmentLine.Unspecified }
            .associateWith { placeable[it] + top }
}

/** Whether every span of this string leaves the line height alone. */
private fun AnnotatedString.spansKeepTheLineHeight(): Boolean =
    spanStyles.none { span ->
        val style = span.item
        style.fontSize.isSpecified || style.fontFamily != null || style.platformStyle != null ||
            style.baselineShift != null
    }
