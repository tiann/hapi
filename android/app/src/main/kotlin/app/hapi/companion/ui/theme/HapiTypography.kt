package app.hapi.companion.ui.theme

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R

/**
 * Reading metrics are the web client's: 15/28 body (`--app-chat-font-size` /
 * `--app-chat-line-height`), 14/20 code, 12/16 captions, and the headings of
 * its markdown (16.8 / 16 / 15.2 / 14.7 / 14.4 / 14.1sp, semibold). sp
 * delegates scaling (including Android 14's nonlinear scaling) to the
 * platform.
 */
/**
 * The measurer the app's `Text` lays its Latin references out with (see
 * `ui/components/HapiText.kt`): one for the whole composition, given by
 * `HapiTheme`. A text outside the theme measures with one of its own.
 */
val LocalLineBoxes = staticCompositionLocalOf<TextMeasurer?> { null }

object HapiTypography {
    /**
     * JetBrains Mono NL (SIL OFL 1.1; license in the font's name table). The
     * no-ligature cut keeps `!=`/`->` in agent output literal, like SF Mono.
     */
    val monoFamily = FontFamily(
        Font(R.font.jetbrains_mono_regular, FontWeight.Normal),
        Font(R.font.jetbrains_mono_bold, FontWeight.Bold),
    )

    /**
     * Leading is distributed between lines only (iOS `lineSpacing`): the first
     * line's ascent and the last line's descent are trimmed, so block spacing
     * tokens measure the visible gap instead of hidden half-leading.
     */
    private val trimmedLeading = LineHeightStyle(
        alignment = LineHeightStyle.Alignment.Center,
        trim = LineHeightStyle.Trim.Both,
    )

    /**
     * Line boxes whole, the way a browser keeps them for a `line-height`:
     * the first line keeps the half-leading above it and the last the
     * half-leading under it, so a paragraph of n lines is n × line-height tall.
     */
    private val wholeLeading = LineHeightStyle(
        alignment = LineHeightStyle.Alignment.Center,
        trim = LineHeightStyle.Trim.None,
    )

    /**
     * [style] with whole line boxes (see [wholeLeading]): a browser keeps a
     * `line-height` whole on the first and the last line too, and the text a
     * card is measured to — a badge, a status line, a count — is sized by
     * those boxes.
     */
    fun wholeLines(style: TextStyle): TextStyle = style.copy(lineHeightStyle = wholeLeading)

    /**
     * Primary reading style: chat bubbles and long-form markdown. Its lines
     * are whole (see [wholeLeading]): the web's text is sized by its line
     * boxes, and every padding and margin around it is measured to those —
     * a user bubble is 10 + 2 × 28 + 10 = 76, as on the web.
     */
    val body = TextStyle(
        fontSize = 15.sp,
        lineHeight = 28.sp,
        letterSpacing = 0.sp,
        lineHeightStyle = wholeLeading,
        // Strict CJK breaking rules and high-quality line filling.
        lineBreak = LineBreak.Paragraph,
    )

    /**
     * Monospace style for code blocks, CLI output and diffs. Material has no
     * code slot, so views that render code consume this token directly.
     */
    val code = TextStyle(
        fontFamily = monoFamily,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        letterSpacing = 0.sp,
        lineHeightStyle = trimmedLeading,
    )

    /** Compact metadata style: timestamps, counters, tool subtitles. */
    val caption = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, letterSpacing = 0.sp)

    /** Tool summary titles and similar one-line labels (iOS 15pt medium). */
    val rowTitle = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, letterSpacing = 0.sp, fontWeight = FontWeight.Medium)

    /** Tool summary subtitles and secondary row text (iOS 13pt). */
    val rowSubtitle = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, letterSpacing = 0.sp)

    /**
     * Markdown heading by level, the web client's (`markdown-text.tsx`):
     * `text-[1.05rem]`, `text-base`, `text-[0.95rem]`, `text-[0.92rem]`,
     * `text-[0.9rem]`, `text-[0.88rem]`, all semibold; `text-base` brings the
     * second its own 24sp line, the rest keep the body's 28; the first two
     * track 1% tighter.
     */
    fun heading(level: Int): TextStyle {
        val (size, tracking) = when (level.coerceIn(1, 6)) {
            1 -> 16.8f to -0.17f
            2 -> 16f to -0.16f
            3 -> 15.2f to 0f
            4 -> 14.7f to 0f
            5 -> 14.4f to 0f
            else -> 14.1f to 0f
        }
        return body.copy(
            fontSize = size.sp,
            lineHeight = if (level == 2) 24.sp else body.lineHeight,
            letterSpacing = tracking.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }

    /** Material's stock scale; the base the app scale derives every slot from. */
    private val platformDefaults = Typography()

    /**
     * The Material type scale the whole app renders with. `bodyLarge` keeps
     * Material's 16/24, which is the web's `text-base`; reading text is [body]
     * through [LocalHapiTypeStyles], not this slot. [caption] drives
     * `bodySmall`. Body slots drop Material's 0.25–0.5sp tracking, which reads
     * loose next to CJK and system UI text; title and label slots keep their
     * platform defaults.
     */
    val scale: Typography = Typography(
        bodyLarge = platformDefaults.bodyLarge.copy(letterSpacing = 0.sp),
        bodyMedium = platformDefaults.bodyMedium.copy(letterSpacing = 0.sp),
        bodySmall = platformDefaults.bodySmall.copy(
            fontSize = caption.fontSize,
            lineHeight = caption.lineHeight,
            letterSpacing = 0.sp,
        ),
    )
}

/**
 * Owns the minimum margins; children measure against this column, not the
 * display. [horizontal] is the side margin: the web's chat surfaces are
 * `p-3` / `px-3` (12px) — its thread adds 4px inside every assistant, CLI
 * and system-note row, which is what a 16px column comes to for reading text.
 */
@Composable
fun ReadingColumn(
    modifier: Modifier = Modifier,
    horizontal: Dp = 16.dp,
    content: @Composable BoxScope.() -> Unit,
) {
    Box(modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.widthIn(max = 752.dp).fillMaxWidth().padding(horizontal = horizontal), content = content)
    }
}
