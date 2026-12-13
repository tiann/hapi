package app.hapi.companion.ui.markdown

import android.content.Context
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import app.hapi.companion.feature.chat.share.ShareCardMath
import app.hapi.companion.feature.chat.share.ShareCardMathCapture
import app.hapi.companion.feature.chat.share.ShareCardMathRequest
import kotlin.math.roundToInt
import kotlinx.coroutines.withTimeoutOrNull

/** How long one inline formula may take before the run gives up on it. */
private const val INLINE_CAPTURE_TIMEOUT_MS: Long = 1_800L

/**
 * Inline math on the chat surface (P6z): a formula is drawn by KaTeX, not by a
 * font, so it cannot live in the text run itself — it takes a placeholder the
 * run reserves, and a picture drawn into that box.
 *
 * The pieces, and why they are separate:
 * - [InlineMathBox] — the box reserved *before* a picture exists, in em of the
 *   surrounding text. It is a pure function of the TeX source
 *   ([reserveInlineMathBox]), so a formula's space is the same on every
 *   composition and every device: while the capture is on its way (and while a
 *   streamed formula is still growing) the line already has the room, and the
 *   picture arriving never moves the text around it.
 * - [InlineMathMetrics] — the exact ink size of formulas this process already
 *   rendered, in the same em units. A second sight of `$x^2$` reserves its real
 *   size instead of the estimate; nothing ever *re-widens* a mounted run, which
 *   is what keeps a fill-in from jumping.
 * - [InlineMathRenderer] — the capture itself. It reuses the offline KaTeX path
 *   the shared card already renders with ([ShareCardMathCapture] over
 *   [buildMathDocument] and the bundled `assets/katex/`), so inline math and
 *   display math can never disagree about how a formula looks; a formula the
 *   renderer cannot produce ink for resolves to `null` and the run falls back to
 *   the raw TeX it came from.
 */

/** A formula's box in em of the text it sits in: width, and the split at the baseline. */
internal data class InlineMathBox(
    val widthEm: Float,
    /** Room above the text baseline (most of a formula). */
    val ascentEm: Float,
    /** Room below it (subscripts, fraction denominators). */
    val descentEm: Float,
) {
    val heightEm: Float get() = ascentEm + descentEm
}

/** Tall constructs: they add room above the baseline on top of the base box. */
private val TALL_COMMANDS = listOf(
    "\\frac", "\\dfrac", "\\tfrac", "\\binom", "\\sqrt", "\\sum", "\\prod", "\\int", "\\iint",
    "\\oint", "\\lim", "\\begin", "\\end", "\\overline", "\\underline", "\\left", "\\right",
    "\\hat", "\\bar", "\\vec", "\\dot", "\\ddot", "\\overset", "\\underset", "\\stackrel",
    "\\matrix", "\\cases", "\\array", "\\substack",
)

/** Operators that are set wide, so the box is not guessed shorter than the glyphs. */
private const val WIDE_OPERATORS = "+-=<>≤≥≠≈±∓×÷⋅·→←↔⇒⇔∈∉⊂⊃∪∩∑∏∫"

/**
 * The space a formula is given before (or instead of) a captured picture.
 *
 * Deliberately a *textual* estimate — one pass over the TeX, no layout, no
 * platform font — because its whole job is to be available synchronously, at
 * build time, on every device alike. It never needs to be exact: [InlineMathBox]
 * is what a formula gets while its picture is pending, and the picture is
 * scaled into it, so a slightly generous box costs a few pixels of margin and
 * never a jump.
 */
internal fun reserveInlineMathBox(latex: String): InlineMathBox {
    var width = 0f
    var ascent = 0.95f
    var descent = 0.35f
    var superscript = false
    var subscript = false
    var index = 0
    while (index < latex.length) {
        val ch = latex[index]
        when {
            ch == '\\' -> {
                var end = index + 1
                if (end < latex.length && !latex[end].isLetter()) end += 1
                else while (end < latex.length && latex[end].isLetter()) end += 1
                val command = latex.substring(index, end)
                width += if (command in TALL_COMMANDS) 1.1f else 0.95f
                when {
                    command == "\\frac" || command == "\\dfrac" || command == "\\tfrac" ||
                        command == "\\binom" || command == "\\begin" || command == "\\matrix" ||
                        command == "\\cases" || command == "\\array" || command == "\\substack" -> {
                        ascent += 0.55f
                        descent += 0.55f
                    }
                    command == "\\sqrt" || command == "\\sum" || command == "\\prod" ||
                        command == "\\int" || command == "\\iint" || command == "\\oint" -> ascent += 0.35f
                }
                index = end
            }
            ch == '^' -> {
                if (!superscript) ascent += 0.32f
                superscript = true
                index += 1
            }
            ch == '_' -> {
                if (!subscript) descent += 0.28f
                subscript = true
                index += 1
            }
            ch.isWhitespace() -> {
                width += 0.28f
                index += 1
            }
            ch in WIDE_OPERATORS -> {
                width += 0.7f
                index += 1
            }
            ch == '(' || ch == ')' || ch == '[' || ch == ']' || ch == '|' -> {
                width += 0.42f
                index += 1
            }
            ch == '{' || ch == '}' -> index += 1
            ch.isUpperCase() -> {
                width += 0.66f
                index += 1
            }
            ch.isLetterOrDigit() -> {
                width += 0.55f
                index += 1
            }
            ch.code > 0x2E80 -> {
                width += 1.0f
                index += 1
            }
            else -> {
                width += 0.5f
                index += 1
            }
        }
    }
    return InlineMathBox(
        widthEm = width.coerceIn(0.6f, 40f),
        ascentEm = ascent.coerceIn(0.9f, 3.2f),
        descentEm = descent.coerceIn(0.3f, 2.4f),
    )
}

/**
 * The exact box of every formula this process has already rendered, in em:
 * measured from the captured ink (its width, and its height split at the
 * baseline) and keyed by the formula's source alone, so the same `$x^2$` in two
 * messages reserves the same room at every font size.
 *
 * Written once per formula and only read afterwards — the point of the cache is
 * that a run which was laid out with the estimate keeps the estimate, while the
 * next composition of the same formula starts from the truth.
 */
internal object InlineMathMetrics {
    private const val MAX_ENTRIES = 256
    private val boxes = object : LinkedHashMap<String, InlineMathBox>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, InlineMathBox>): Boolean =
            size > MAX_ENTRIES
    }

    /** The measured box for [latex], or null when this process has not captured it yet. */
    @Synchronized
    fun exact(latex: String): InlineMathBox? = boxes[latex]

    /** Records a captured formula: ink [widthPx] x [heightPx] at [fontPx]. */
    @Synchronized
    fun record(latex: String, widthPx: Int, heightPx: Int, fontPx: Int) {
        if (widthPx <= 0 || heightPx <= 0 || fontPx <= 0) return
        val widthEm = widthPx.toFloat() / fontPx
        val heightEm = heightPx.toFloat() / fontPx
        // KaTeX ink is mostly above the axis; the visual baseline of a simple
        // formula sits at ~78% of its height (fractions push it up, which the
        // clamp keeps inside the base box).
        val ascent = (heightEm * 0.78f).coerceIn(0.7f, 3.4f)
        boxes[latex] = InlineMathBox(
            widthEm = widthEm.coerceIn(0.4f, 60f),
            ascentEm = ascent,
            descentEm = (heightEm - ascent).coerceIn(0.05f, 2.6f),
        )
    }

    @Synchronized
    fun clear() = boxes.clear()
}

/** What one inline formula needs from the renderer. */
internal data class InlineMathRequest(
    val latex: String,
    /** The formula's color (KaTeX draws with `currentColor`). */
    val textColorArgb: Int,
    /** The body font size in physical pixels — the size the picture is drawn at. */
    val fontPx: Int,
) {
    /** Identity of the produced picture: the same formula at the same size and color is one bitmap. */
    val key: String get() = "$latex\u0000$textColorArgb\u0000$fontPx"
}

/** Renders one inline formula to a picture, or null when it cannot be drawn. */
internal fun interface InlineMathRenderer {
    suspend fun render(request: InlineMathRequest): ImageBitmap?
}

/** The pictures an inline text run can draw, and the formulas that resolved to nothing. */
internal data class InlineMathState(
    val bitmaps: Map<String, ImageBitmap> = emptyMap(),
    /** Keys whose renderer returned no ink: those runs print their TeX instead. */
    val failed: Set<String> = emptySet(),
)

/**
 * Resolve every formula of one text run, in document order and at most once
 * each: a picture this process already holds is taken as is, a formula known to
 * fail is not asked again, and the rest go to [renderer] one after another (the
 * capture lays out a WebView per formula, so they must not race).
 */
internal suspend fun resolveInlineMath(
    requests: List<InlineMathRequest>,
    renderer: InlineMathRenderer,
): InlineMathState {
    val bitmaps = HashMap<String, ImageBitmap>()
    val failed = HashSet<String>()
    for (request in requests) {
        if (request.key in failed) continue
        val cached = InlineMathBitmaps.get(request.key)
        if (cached != null) {
            bitmaps[request.key] = cached
            continue
        }
        if (InlineMathBitmaps.hasFailed(request.key)) {
            failed += request.key
            continue
        }
        val bitmap = runCatching { renderer.render(request) }.getOrNull()
        if (bitmap == null) {
            InlineMathBitmaps.noteFailure(request)
            failed += request.key
        } else {
            InlineMathBitmaps.put(request, bitmap)
            InlineMathMetrics.record(
                latex = request.latex,
                widthPx = bitmap.width,
                heightPx = bitmap.height,
                fontPx = request.fontPx,
            )
            bitmaps[request.key] = bitmap
        }
    }
    return InlineMathState(bitmaps = bitmaps, failed = failed)
}

/**
 * The real renderer: the offline KaTeX WebView the shared card uses, one
 * throwaway view per formula, cropped to its ink. A context is enough; the
 * view is never attached to a window.
 */
internal class KaTeXInlineMathRenderer(private val context: Context) : InlineMathRenderer {
    override suspend fun render(request: InlineMathRequest): ImageBitmap? {
        val fontPx = request.fontPx.coerceAtLeast(8)
        val box = InlineMathMetrics.exact(request.latex) ?: reserveInlineMathBox(request.latex)
        // An inline formula must not hold its line hostage: the capture is
        // bounded tighter than the card's, and a view that never answers (a
        // platform without a WebView, a hung page) leaves the run with its TeX.
        val bitmap = withTimeoutOrNull(INLINE_CAPTURE_TIMEOUT_MS) {
            ShareCardMathCapture.capture(
                context = context,
                request = ShareCardMathRequest(key = request.key, latex = request.latex, display = false),
                // The capture crops to ink, so the box only has to be wide enough
                // that KaTeX does not have to squeeze the formula.
                widthPx = (box.widthEm * fontPx * 1.8f).roundToInt().coerceIn(64, 2048),
                heightCapPx = (box.heightEm * fontPx * 3f).roundToInt().coerceIn(64, 1024),
                textColorArgb = request.textColorArgb,
                fontSizePx = fontPx,
            )
        } ?: return null
        return runCatching { bitmap.asImageBitmap() }.getOrNull()
    }
}

/**
 * The renderer the markdown walker uses. Null (the default) means the offline
 * KaTeX capture; tests provide a fake so a JVM run never needs a WebView.
 */
internal val LocalInlineMathRenderer = staticCompositionLocalOf<InlineMathRenderer?> { null }

/** The pictures this process has already rendered, by [InlineMathRequest.key]. */
internal object InlineMathBitmaps {
    private const val MAX_ENTRIES = 96
    private val bitmaps = object : LinkedHashMap<String, ImageBitmap>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ImageBitmap>): Boolean =
            size > MAX_ENTRIES
    }
    private val failed = LinkedHashSet<String>()

    @Synchronized
    fun get(key: String): ImageBitmap? = bitmaps[key]

    @Synchronized
    fun put(request: InlineMathRequest, bitmap: ImageBitmap) {
        bitmaps[request.key] = bitmap
    }

    /** A formula this process could not capture: it falls back to its TeX, and is not asked again. */
    @Synchronized
    fun noteFailure(request: InlineMathRequest) {
        if (failed.size > MAX_ENTRIES) failed.clear()
        failed += request.key
    }

    @Synchronized
    fun hasFailed(key: String): Boolean = key in failed

    @Synchronized
    fun clear() {
        bitmaps.clear()
        failed.clear()
    }
}