package app.hapi.companion.feature.chat.share

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.text.TextPaint
import java.io.File
import kotlin.math.ceil

/**
 * Renders a positioned card onto a bitmap and writes it out as a PNG.
 *
 * All placement decisions happen in the pure layout engine; this layer only
 * owns paint metrics, drawing and file output, keeping the android surface
 * as thin as possible. Rich text is drawn run by run (A), code blocks with
 * their background and language band (B), tables as a grid with a header (C),
 * and pictures through a rounded clip at the exact rect the layout reserved
 * (D).
 */
object ShareCardBitmap {

    /** Fixed raster width; tall enough for crisp full-width previews. */
    const val CARD_WIDTH_PX = 1080

    private const val TITLE_SIZE = 46f
    private const val META_SIZE = 27f
    internal const val BODY_SIZE = 31f
    private const val FOOTER_SIZE = 24f
    private const val CODE_SIZE = 26f
    private const val CODE_LABEL_SIZE = 17f
    private const val TABLE_SIZE = 26f
    private const val LINE_HEIGHT_FACTOR = 1.24f

    private const val BACKGROUND = Color.WHITE
    private const val TITLE_INK = 0xFF111827.toInt()
    private const val META_INK = 0xFF6B7280.toInt()
    private const val USER_INK = 0xFF111827.toInt()
    internal const val AGENT_INK = 0xFF1F2937.toInt()
    private const val FOOTER_INK = 0xFF9CA3AF.toInt()
    private const val BUBBLE_FILL = 0xFFEFF2F5.toInt()
    private const val RULE_INK = 0xFFE5E7EB.toInt()
    private const val CODE_INK = 0xFF1F2937.toInt()
    private const val CODE_FILL = 0xFFF3F4F6.toInt()
    private const val CODE_LABEL_FILL = 0xFFE8EAED.toInt()
    private const val CODE_LABEL_INK = 0xFF6B7280.toInt()
    private const val INLINE_CODE_FILL = 0xFFEBEDF0.toInt()
    private const val INLINE_CODE_INK = 0xFFB3261E.toInt()
    private const val LINK_INK = 0xFF1D4ED8.toInt()
    private const val TABLE_INK = 0xFF1F2937.toInt()
    private const val TABLE_FILL = 0xFFF9FAFB.toInt()
    private const val TABLE_HEADER_FILL = 0xFFF1F3F5.toInt()
    private const val TABLE_GRID_INK = 0xFFD5D9DF.toInt()

    /** Corner radius of an inline code chip. */
    private const val INLINE_CODE_RADIUS = 5f

    /** Room an inline code chip adds around its glyphs (mirrors `ShareCardMetrics`). */
    private const val INLINE_CODE_PAD = 6f

    /** Cache folder for shared card images, cleaned of day-old leftovers. */
    private const val CACHE_DIR_NAME = "share-images"
    private const val CACHE_LIFETIME_MS = 86_400_000L

    /**
     * Paint for one style + emphasis combination. Measurement and drawing go
     * through the same paint, so the layout's wraps are exactly what lands on
     * the picture.
     */
    private class PaintCache {
        private val paints = mutableMapOf<Pair<ShareCardTextStyle, ShareInlineStyle>, TextPaint>()
        private val codePaints = mutableMapOf<Boolean, TextPaint>()

        fun paint(style: ShareCardTextStyle, inline: ShareInlineStyle): TextPaint =
            paints.getOrPut(style to inline) { build(style, inline) }

        /**
         * A highlighted code slice's paint (P6t): monospace, plain or bold, in
         * the code ink. The layout measures a fence's slices through this very
         * paint ([measureSpan]) and the renderer draws them with it, so a line's
         * wrap and its ink can never disagree.
         */
        fun codePaint(bold: Boolean): TextPaint = codePaints.getOrPut(bold) {
            TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                textSize = CODE_SIZE
                typeface = if (bold) Typeface.create(Typeface.MONOSPACE, Typeface.BOLD) else Typeface.MONOSPACE
                color = CODE_INK
            }
        }

        private fun build(style: ShareCardTextStyle, inline: ShareInlineStyle): TextPaint =
            TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
                textSize = sizeFor(style)
                typeface = typefaceFor(inline)
                color = inkFor(style, inline)
                if (inline.strike) flags = flags or Paint.STRIKE_THRU_TEXT_FLAG
                if (inline.link) flags = flags or Paint.UNDERLINE_TEXT_FLAG
            }
    }

    private fun sizeFor(style: ShareCardTextStyle): Float = when (style) {
        ShareCardTextStyle.TITLE -> TITLE_SIZE
        ShareCardTextStyle.META -> META_SIZE
        ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> BODY_SIZE
        ShareCardTextStyle.FOOTER -> FOOTER_SIZE
        ShareCardTextStyle.CODE -> CODE_SIZE
        ShareCardTextStyle.CODE_LABEL -> CODE_LABEL_SIZE
        ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> TABLE_SIZE
    }

    private fun lineHeightFor(style: ShareCardTextStyle): Float = sizeFor(style) * LINE_HEIGHT_FACTOR

    private fun typefaceFor(inline: ShareInlineStyle): Typeface = when {
        inline.code && inline.bold -> Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        inline.code -> Typeface.MONOSPACE
        inline.bold && inline.italic -> Typeface.create(Typeface.DEFAULT, Typeface.BOLD_ITALIC)
        inline.bold -> Typeface.DEFAULT_BOLD
        inline.italic -> Typeface.create(Typeface.DEFAULT, Typeface.ITALIC)
        else -> Typeface.DEFAULT
    }

    private fun inkFor(style: ShareCardTextStyle, inline: ShareInlineStyle): Int {
        if (style == ShareCardTextStyle.TABLE || style == ShareCardTextStyle.TABLE_HEADER) return TABLE_INK
        if (style == ShareCardTextStyle.CODE) return CODE_INK
        if (style == ShareCardTextStyle.CODE_LABEL) return CODE_LABEL_INK
        if (inline.link) return LINK_INK
        if (inline.code) return INLINE_CODE_INK
        return when (style) {
            ShareCardTextStyle.TITLE -> TITLE_INK
            ShareCardTextStyle.META -> META_INK
            ShareCardTextStyle.USER -> USER_INK
            ShareCardTextStyle.AGENT -> AGENT_INK
            ShareCardTextStyle.FOOTER -> FOOTER_INK
            else -> AGENT_INK
        }
    }

    /** Paint-backed metrics for the layout engine. */
    fun createMeasurer(): ShareTextMeasurer {
        val paints = PaintCache()
        return object : ShareTextMeasurer {
            override fun measureText(text: String, style: ShareCardTextStyle): Float =
                paints.paint(style, ShareInlineStyle.Plain).measureText(text)

            override fun lineHeight(style: ShareCardTextStyle): Float = lineHeightFor(style)

            override fun measureRun(text: String, style: ShareCardTextStyle, inline: ShareInlineStyle): Float =
                paints.paint(style, inline).measureText(text)

            /** The same paint a highlighted slice is drawn with, so the wrap is the ink (P6t). */
            override fun measureSpan(text: String, style: ShareCardTextStyle, span: ShareCardCodeSpan): Float =
                paints.codePaint(span.bold).measureText(text)
        }
    }

    /** Draw [layout] into a new bitmap. */
    fun renderBitmap(layout: ShareCard, pictures: Map<String, Bitmap> = emptyMap()): Bitmap {
        val bitmap = Bitmap.createBitmap(
            layout.width.toInt(),
            ceil(layout.height).toInt().coerceAtLeast(1),
            Bitmap.Config.ARGB_8888,
        )
        val canvas = Canvas(bitmap)
        canvas.drawColor(BACKGROUND)

        val bubblePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = BUBBLE_FILL }
        layout.bubbles.forEach { bubble ->
            canvas.drawRoundRect(
                RectF(bubble.left, bubble.top, bubble.right, bubble.bottom),
                bubble.radius, bubble.radius, bubblePaint,
            )
        }
        val paints = PaintCache()
        layout.tables.forEach { drawTable(canvas, it) }
        layout.codeBlocks.forEach { drawCodeBlock(canvas, it, paints) }
        layout.images.forEach { image ->
            val picture = pictures[image.key] ?: return@forEach
            drawPicture(canvas, image, picture)
        }

        layout.lines.forEach { line ->
            drawLine(canvas, line, paints, pictures)
        }

        val rule = Paint().apply { color = RULE_INK; strokeWidth = 2f }
        val inset = layout.width * 0.044f
        canvas.drawLine(inset, layout.dividerTop, layout.width - inset, layout.dividerTop, rule)
        return bitmap
    }

    /**
     * Draw one placed line: its runs left to right when it carries them (A),
     * else its text under the style's plain paint. A run that resolved to a
     * formula bitmap (A) is drawn as that bitmap, one line tall, and only falls
     * back to its LaTeX text when the bitmap is missing.
     */
    private fun drawLine(
        canvas: Canvas,
        line: ShareCardLine,
        paints: PaintCache,
        pictures: Map<String, Bitmap>,
    ) {
        val lineHeight = lineHeightFor(line.style)
        if (line.runs.isEmpty()) {
            val paint = paints.paint(line.style, ShareInlineStyle.Plain)
            canvas.drawText(line.text, line.left, baseline(line.top, lineHeight, paint), paint)
            return
        }
        var x = line.left
        val chipPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = INLINE_CODE_FILL }
        line.runs.forEach { run ->
            if (run.text.isEmpty()) return@forEach
            val formula = run.mathKey?.let { pictures[it] }
            if (formula != null) {
                val box = ShareCardLayout.inlineMathSize(
                    ShareImageSize(formula.width, formula.height),
                    lineHeight,
                )
                val top = line.top + (lineHeight - box.height) / 2f
                canvas.drawBitmap(
                    formula,
                    null,
                    RectF(x, top, x + box.width, top + box.height),
                    Paint(Paint.FILTER_BITMAP_FLAG),
                )
                x += box.width
                return@forEach
            }
            val paint = paints.paint(line.style, run.inline)
            val width = paint.measureText(run.text)
            if (run.inline.code) {
                // The chip covers the padded run; the glyphs sit inside it.
                val chipWidth = width + 2 * INLINE_CODE_PAD
                canvas.drawRoundRect(
                    RectF(x, line.top + lineHeight * 0.12f, x + chipWidth, line.top + lineHeight * 0.88f),
                    INLINE_CODE_RADIUS, INLINE_CODE_RADIUS, chipPaint,
                )
                canvas.drawText(run.text, x + INLINE_CODE_PAD, baseline(line.top, lineHeight, paint), paint)
                x += chipWidth
            } else {
                canvas.drawText(run.text, x, baseline(line.top, lineHeight, paint), paint)
                x += width
            }
        }
    }

    /**
     * Web `pre` card: rounded background, an uppercase language band, a gutter
     * of line numbers, and mono lines in the thread's own colours (P6t).
     *
     * The numbers are right-aligned in the gutter the layout reserved, and every
     * line is drawn slice by slice through [ShareCardCodeBlock.lineSpans]: the
     * plain runs in the code ink, a highlighted token in its own colour and
     * weight. Those are the very spans the layout measured the line with, so the
     * wrap and the ink agree character for character.
     */
    private fun drawCodeBlock(canvas: Canvas, block: ShareCardCodeBlock, paints: PaintCache) {
        val rect = RectF(block.left, block.top, block.right, block.bottom)
        val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = CODE_FILL }
        canvas.drawRoundRect(rect, block.radius, block.radius, fill)
        val codePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = CODE_INK
            textSize = CODE_SIZE
            typeface = Typeface.MONOSPACE
        }
        if (block.language != null) {
            // The band keeps the box's rounded top and squares off at its foot.
            canvas.save()
            canvas.clipRect(rect.left, rect.top, rect.right, block.labelBottom)
            canvas.drawRoundRect(
                rect, block.radius, block.radius,
                Paint(Paint.ANTI_ALIAS_FLAG).apply { color = CODE_LABEL_FILL },
            )
            canvas.restore()
            val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = CODE_LABEL_INK
                textSize = CODE_LABEL_SIZE
                typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
                letterSpacing = 0.08f
            }
            val bandTop = block.top + block.padding * 0.4f
            val bandHeight = block.labelBottom - bandTop
            canvas.drawText(
                block.language,
                block.left + block.padding,
                baseline(bandTop, bandHeight, labelPaint),
                labelPaint,
            )
        }
        if (block.gutterWidth > 0f) {
            // The numbers sit at the gutter's foot, the code's own air after them.
            val gutterPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = ShareCardCodeStyle.GUTTER_INK
                textSize = CODE_SIZE
                typeface = Typeface.MONOSPACE
            }
            val numbersRight = block.codeLeft - ShareCardCodeStyle.GUTTER_GAP
            block.lines.indices.forEach { index ->
                val number = block.numberOf(index)
                if (number.isEmpty()) return@forEach
                val top = block.labelBottom + index * block.lineHeight
                canvas.drawText(
                    number,
                    numbersRight - gutterPaint.measureText(number),
                    baseline(top, block.lineHeight, gutterPaint),
                    gutterPaint,
                )
            }
        }
        block.lines.forEachIndexed { index, text ->
            val top = block.labelBottom + index * block.lineHeight
            val baselineY = baseline(top, block.lineHeight, codePaint)
            drawCodeLine(canvas, text, block.spansOf(index), block.codeLeft, baselineY, codePaint, paints)
        }
    }

    /**
     * One code line, plain runs and highlighted slices in their own paints. A
     * slice's advance comes from its own paint, which is the advance the layout
     * measured it with, so nothing shifts between measurement and drawing.
     */
    private fun drawCodeLine(
        canvas: Canvas,
        text: String,
        spans: List<ShareCardCodeSpan>,
        left: Float,
        baselineY: Float,
        codePaint: Paint,
        paints: PaintCache,
    ) {
        if (spans.isEmpty()) {
            canvas.drawText(text, left, baselineY, codePaint)
            return
        }
        var x = left
        var cursor = 0
        for (span in spans) {
            val start = span.start.coerceIn(cursor, text.length)
            val end = span.end.coerceIn(start, text.length)
            if (end <= start) continue
            if (start > cursor) {
                val plain = text.substring(cursor, start)
                canvas.drawText(plain, x, baselineY, codePaint)
                x += codePaint.measureText(plain)
            }
            val spanPaint = paints.codePaint(span.bold).apply { color = span.color }
            val slice = text.substring(start, end)
            canvas.drawText(slice, x, baselineY, spanPaint)
            x += spanPaint.measureText(slice)
            cursor = end
        }
        if (cursor < text.length) canvas.drawText(text.substring(cursor), x, baselineY, codePaint)
    }

    /** Web table: rounded light grid, a shaded header row, one line per cell. */
    private fun drawTable(canvas: Canvas, table: ShareCardTable) {
        val rect = RectF(table.left, table.top, table.right, table.bottom)
        canvas.drawRoundRect(
            rect, table.radius, table.radius,
            Paint(Paint.ANTI_ALIAS_FLAG).apply { color = TABLE_FILL },
        )
        canvas.save()
        canvas.clipRect(rect)
        canvas.drawRect(
            table.left, table.top, table.right, table.top + table.headerHeight,
            Paint(Paint.ANTI_ALIAS_FLAG).apply { color = TABLE_HEADER_FILL },
        )
        canvas.restore()

        val grid = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = TABLE_GRID_INK
            style = Paint.Style.STROKE
            strokeWidth = 2f
        }
        canvas.drawRoundRect(rect, table.radius, table.radius, grid)
        var rowTop = table.top + table.headerHeight
        while (rowTop < table.bottom - 0.5f) {
            canvas.drawLine(table.left, rowTop, table.right, rowTop, grid)
            rowTop += table.rowHeight
        }
        var columnLeft = table.left
        table.columnWidths.dropLast(1).forEach { width ->
            columnLeft += width
            canvas.drawLine(columnLeft, table.top, columnLeft, table.bottom, grid)
        }

        val headerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = TABLE_INK
            textSize = TABLE_SIZE
            typeface = Typeface.DEFAULT_BOLD
        }
        val cellPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = TABLE_INK
            textSize = TABLE_SIZE
            typeface = Typeface.DEFAULT
        }
        val headerLineHeight = table.headerHeight - 2 * table.cellPaddingY
        table.header.forEachIndexed { index, cell ->
            val x = table.left + table.columnWidths.take(index).sum() + table.cellPaddingX
            canvas.drawText(
                cell,
                x,
                baseline(table.top + table.cellPaddingY, headerLineHeight, headerPaint),
                headerPaint,
            )
        }
        table.rows.forEachIndexed { rowIndex, row ->
            val top = table.top + table.headerHeight + rowIndex * table.rowHeight + table.cellPaddingY
            val lineHeight = table.rowHeight - 2 * table.cellPaddingY
            row.forEachIndexed { index, cell ->
                val x = table.left + table.columnWidths.take(index).sum() + table.cellPaddingX
                canvas.drawText(cell, x, baseline(top, lineHeight, cellPaint), cellPaint)
            }
        }
    }

    /**
     * Draw one picture into its reserved rect, clipped to a rounded corner (D).
     * A formula's box carries no radius (A): it is painted straight, its own
     * transparent background letting the card show through. A diagram (P6t)
     * carries the code box's radius, so it reads as a fence's body.
     */
    private fun drawPicture(canvas: Canvas, image: ShareCardImage, picture: Bitmap) {
        val rect = RectF(image.left, image.top, image.right, image.bottom)
        val paint = Paint(Paint.FILTER_BITMAP_FLAG)
        if (image.radius <= 0f) {
            canvas.drawBitmap(picture, null, rect, paint)
            return
        }
        canvas.save()
        canvas.clipPath(
            Path().apply { addRoundRect(rect, image.radius, image.radius, Path.Direction.CW) },
        )
        canvas.drawBitmap(picture, null, rect, paint)
        canvas.restore()
    }

    /** Top of a line box → the baseline that centres it there. */
    private fun baseline(top: Float, lineHeight: Float, paint: Paint): Float {
        val metrics = paint.fontMetrics
        return top + (lineHeight - metrics.descent - metrics.ascent) / 2f
    }

    /**
     * Write [bitmap] as a PNG under the share-image cache directory and
     * return it. Stale leftovers from previous shares are removed first.
     */
    fun writePng(context: Context, bitmap: Bitmap, fileName: String): File {
        val directory = File(context.cacheDir, CACHE_DIR_NAME).apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - CACHE_LIFETIME_MS
        directory.listFiles()?.forEach { file ->
            if (file.isFile && file.lastModified() < cutoff) file.delete()
        }
        val target = File(directory, fileName)
        target.outputStream().use { output ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)
        }
        return target
    }
}
