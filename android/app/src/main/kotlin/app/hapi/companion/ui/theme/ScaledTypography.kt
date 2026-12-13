package app.hapi.companion.ui.theme

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.isUnspecified

/**
 * The three [HapiTypography] reading tiers (15/28 body, 14/20 code, 12/16
 * caption), at the sizes the web client writes them.
 *
 * They are deliberately **not** pre-multiplied by the Display font scale: that
 * scale rides the composition's [Density.fontScale] instead ([HapiFontScale]),
 * for the same reason the web client scales its root `rem` rather than each
 * component. One mechanism means a reading token and a Material slot beside it
 * grow by the same amount, and a chat bubble — which reads [body] — is not
 * scaled once by its token and again by the density.
 */
data class HapiTypeStyles(
    val body: TextStyle,
    val code: TextStyle,
    val caption: TextStyle,
)

/** Pure scaling helpers — JVM-testable, no composition dependency. */
object HapiTypeScale {

    /** The factor a stored tier stands for, guarded: a nonsense value renders at 100%. */
    fun factorOf(factor: Float): Float = if (factor.isFinite() && factor > 0f) factor else 1f

    /**
     * Scales one tier's size and line height by [factor]; font family, weight,
     * and spacing pass through untouched. Unspecified units (line height is
     * optional on arbitrary styles) stay unspecified rather than collapsing
     * to a scaled zero.
     */
    fun scaled(style: TextStyle, factor: Float): TextStyle = style.copy(
        fontSize = if (style.fontSize.isUnspecified) style.fontSize else style.fontSize * factor,
        lineHeight = if (style.lineHeight.isUnspecified) style.lineHeight else style.lineHeight * factor,
    )

    /** All three tiers scaled by [factor] (1f = the stock [HapiTypography] values). */
    fun stylesFor(factor: Float): HapiTypeStyles = HapiTypeStyles(
        body = scaled(HapiTypography.body, factor),
        code = scaled(HapiTypography.code, factor),
        caption = scaled(HapiTypography.caption, factor),
    )

    /**
     * The composition density an in-app [factor] renders at (P6c).
     *
     * Only [Density.fontScale] moves: `sp` text — Material's slots, the
     * reading tokens, and screens' own sizes alike — grows, while `dp` stays
     * the platform's, so rules, padding and icon metrics keep their
     * proportions (the web client's `--app-font-scale` grows the root `rem`
     * the same way and leaves `px` alone). The system's accessibility scale is
     * *multiplied*, never replaced: a reader at 200% who picks 130% in the app
     * reads at 260%, exactly how Android's own size setting compounds with the
     * web's — and because the amplified number is an ordinary `fontScale`,
     * Android 14's nonlinear sp curve applies to it too, so an in-app 130%
     * renders precisely as the platform's own 130% would.
     */
    fun densityFor(base: Density, factor: Float): Density {
        val scaledFontScale = base.fontScale * factorOf(factor)
        return if (scaledFontScale == base.fontScale) base else Density(base.density, scaledFontScale)
    }
}

/**
 * The in-app Display font scale, applied once for the whole app (P6c): every
 * `sp` inside [content] renders at the platform's scale times [factor].
 *
 * `MainActivity` puts this above the theme, so settings pages, the session
 * list, the home and the new-session form follow the Display setting exactly
 * as the chat already did; because the reading tokens
 * ([LocalHapiTypeStyles]) stay at their base sizes, the chat grows by the
 * factor once, not twice. The ambient density is kept when the factor is 1 or
 * nonsense, so the default composition is untouched.
 */
@Composable
fun HapiFontScale(factor: Float, content: @Composable () -> Unit) {
    val base = LocalDensity.current
    val scaled = remember(base, factor) { HapiTypeScale.densityFor(base, factor) }
    CompositionLocalProvider(LocalDensity provides scaled, content = content)
}

/**
 * The reading tokens for the current composition (`LocalHapiExtendedColors`
 * is the same pattern): the base tiers, unscaled — the app's font scale lives
 * in the density ([HapiFontScale]), so a consumer must not apply it again.
 * Default = the stock sizes, so previews and tests render them without setup.
 */
val LocalHapiTypeStyles = staticCompositionLocalOf { HapiTypeScale.stylesFor(1f) }
