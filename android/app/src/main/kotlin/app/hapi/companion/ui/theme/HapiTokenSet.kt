package app.hapi.companion.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import kotlin.math.floor

/**
 * One theme's colors, named after the web client's CSS custom properties:
 * `--app-chat-user-bg` is [chatUserBg]. The values are the web's own -- the
 * built-in themes are generated from `web/src/index.css` (`HapiTokens.kt`),
 * and a color theme preset is [withPreset] on top of them, the way the web
 * client's `applyColorTheme()` overrides the same properties.
 *
 * The native themes are the web's: the light, dark and OLED sets are what a
 * browser resolves outside Telegram, and the client reads them through
 * `MaterialTheme.hapiTokens` wherever a web component names a token.
 */
@Immutable
data class HapiTokenSet(
    /** True for the dark and OLED themes -- drives syntax highlight themes. */
    val isDark: Boolean,

    // Canvas, text and accent.
    /** `--app-bg`: the canvas every other surface sits on. */
    val bg: Color,
    /** `--app-fg`: primary text. */
    val fg: Color,
    /** `--app-hint`: secondary text, placeholders, quiet icons. */
    val hint: Color,
    /** `--app-link`: the accent -- links and the primary action. */
    val link: Color,
    /** `--app-button`: filled buttons. */
    val button: Color,
    /** `--app-button-text`: text on [button]. */
    val buttonText: Color,
    /** `--app-banner-bg`. */
    val bannerBg: Color,
    /** `--app-banner-text`. */
    val bannerText: Color,
    /** `--app-secondary-bg`: the quieter fills -- secondary buttons, the composer. */
    val secondaryBg: Color,
    /** `--app-dialog-bg`. */
    val dialogBg: Color,

    // The user's messages.
    /** `--app-chat-user-bg`: the user bubble. */
    val chatUserBg: Color,
    /**
     * `--app-chat-user-surface-bg`: what the bubble reads. The stylesheet
     * aliases it to [chatUserBg]; the chat-surface setting replaces it
     * (`LocalChatSurfaceColors`).
     */
    val chatUserSurfaceBg: Color,
    /** `--app-chat-user-fg`: text in the user bubble. */
    val chatUserFg: Color,
    /** `--app-chat-user-chip-bg`: a directive chip inside the bubble. */
    val chatUserChipBg: Color,
    /** `--app-chat-user-chip-fg`. */
    val chatUserChipFg: Color,
    /** `--app-chat-user-chip-action-bg`: a chip's remove button. */
    val chatUserChipActionBg: Color,
    /** `--app-chat-user-chip-action-fg`. */
    val chatUserChipActionFg: Color,
    /** `--app-chat-user-chip-action-hover-fg`. */
    val chatUserChipActionHoverFg: Color,

    // Tool cards.
    /** `--app-tool-card-bg`: cards in the transcript -- tools, reasoning, quotes. */
    val toolCardBg: Color,
    /**
     * `--app-tool-group-bg`: a collapsed group of tools. Aliased to
     * [toolCardBg]; the chat-surface setting replaces it.
     */
    val toolGroupBg: Color,
    /** `--app-tool-card-hover-bg`. */
    val toolCardHoverBg: Color,
    /** `--app-tool-card-accent`: a tool card's leading icon. */
    val toolCardAccent: Color,
    /** `--app-tool-card-muted-action-fg`: a card's quiet actions. */
    val toolCardMutedActionFg: Color,
    /** `--app-tool-card-subtitle`: a tool card's second line. */
    val toolCardSubtitle: Color,

    // Code.
    /** `--app-code-header-bg`: the bar above a code block or diff. */
    val codeHeaderBg: Color,
    /** `--app-code-header-fg`. */
    val codeHeaderFg: Color,
    /** `--app-code-copy-hover-bg`. */
    val codeCopyHoverBg: Color,
    /** `--app-inline-code-border`. */
    val inlineCodeBorder: Color,
    /** `--app-inline-code-fg`. */
    val inlineCodeFg: Color,
    /** `--app-code-bg`: code blocks, diffs. */
    val codeBg: Color,
    /** `--app-inline-code-bg`. */
    val inlineCodeBg: Color,

    // Markdown blocks.
    /** `--app-md-quote-bg`. */
    val mdQuoteBg: Color,
    /** `--app-md-quote-border`: the quote's bar. */
    val mdQuoteBorder: Color,
    /** `--app-md-quote-fg`. */
    val mdQuoteFg: Color,
    /** `--app-md-table-bg`. */
    val mdTableBg: Color,
    /** `--app-md-table-head-bg`. */
    val mdTableHeadBg: Color,
    /** `--app-reasoning-bg`: the extended-thinking card. */
    val reasoningBg: Color,
    /** `--app-mermaid-node-fill`. */
    val mermaidNodeFill: Color,
    /** `--app-mermaid-node-border`. */
    val mermaidNodeBorder: Color,
    /** `--app-mermaid-cluster-fill`. */
    val mermaidClusterFill: Color,
    /** `--app-mermaid-text`. */
    val mermaidText: Color,

    // Lines, overlays and small decorations.
    /** `--app-link-muted`. */
    val linkMuted: Color,
    /** `--app-scrollbar-thumb`. */
    val scrollbarThumb: Color,
    /** `--app-scrollbar-thumb-hover`. */
    val scrollbarThumbHover: Color,
    /** `--app-search-match-bg`. */
    val searchMatchBg: Color,
    /** `--app-search-match-fg`. */
    val searchMatchFg: Color,
    /** `--app-search-match-outline`. */
    val searchMatchOutline: Color,
    /**
     * `--app-border`: hairlines and outlines. Translucent, like on the web --
     * it darkens whatever it is drawn over.
     */
    val border: Color,
    /** `--app-divider`. */
    val divider: Color,
    /** `--app-subtle-bg`: hover and selected fills, quiet badges. */
    val subtleBg: Color,

    // Diffs and git status.
    /** `--app-diff-added-bg`. */
    val diffAddedBg: Color,
    /** `--app-diff-added-text`. */
    val diffAddedText: Color,
    /** `--app-diff-removed-bg`. */
    val diffRemovedBg: Color,
    /** `--app-diff-removed-text`. */
    val diffRemovedText: Color,
    /** `--app-git-staged-color`. */
    val gitStagedColor: Color,
    /** `--app-git-unstaged-color`. */
    val gitUnstagedColor: Color,
    /** `--app-git-deleted-color`. */
    val gitDeletedColor: Color,
    /** `--app-git-renamed-color`. */
    val gitRenamedColor: Color,
    /** `--app-git-untracked-color`. */
    val gitUntrackedColor: Color,

    // Status badges.
    /** `--app-badge-warning-bg`. */
    val badgeWarningBg: Color,
    /** `--app-badge-warning-text`. */
    val badgeWarningText: Color,
    /** `--app-badge-warning-border`. */
    val badgeWarningBorder: Color,
    /** `--app-badge-success-bg`. */
    val badgeSuccessBg: Color,
    /** `--app-badge-success-text`. */
    val badgeSuccessText: Color,
    /** `--app-badge-success-border`. */
    val badgeSuccessBorder: Color,
    /** `--app-badge-error-bg`. */
    val badgeErrorBg: Color,
    /** `--app-badge-error-text`. */
    val badgeErrorText: Color,
    /** `--app-badge-error-border`. */
    val badgeErrorBorder: Color,
) {
    /**
     * This theme under the color theme preset [palette]: the web client's
     * `applyColorTheme()`, property for property. [dark] is the scheme the
     * preset renders in (OLED takes a preset's dark set, as on the web); it
     * picks the directive chip's tint, where the web reads the scheme rather
     * than the palette.
     *
     * Tokens the web does not name here -- diffs, badges, git status, the
     * chip actions -- stay those of the built-in theme.
     */
    fun withPreset(palette: ThemePresetPalette, dark: Boolean): HapiTokenSet = copy(
        bg = palette.background,
        fg = palette.foreground,
        hint = palette.hint,
        link = palette.accent,
        button = palette.accent,
        buttonText = palette.buttonText,
        bannerBg = palette.accent,
        bannerText = palette.buttonText,
        secondaryBg = palette.secondary,
        dialogBg = palette.dialog,
        chatUserBg = palette.surface,
        // The stylesheet aliases these two to the properties above.
        chatUserSurfaceBg = palette.surface,
        toolGroupBg = palette.surface,
        chatUserFg = palette.foreground,
        chatUserChipBg = palette.accent.copy(alpha = if (dark) 0.24f else 0.15f),
        chatUserChipFg = palette.accent,
        toolCardBg = palette.surface,
        toolCardHoverBg = palette.surfaceHover,
        toolCardAccent = palette.hint,
        toolCardMutedActionFg = palette.hint.copy(alpha = 0.72f),
        toolCardSubtitle = palette.hint,
        codeHeaderBg = palette.surfaceHover,
        codeHeaderFg = palette.hint,
        codeBg = palette.code,
        inlineCodeBg = palette.code,
        inlineCodeFg = palette.foreground,
        mdQuoteBg = palette.surface,
        mdQuoteBorder = palette.accent.copy(alpha = 0.35f),
        mdQuoteFg = palette.foreground,
        mdTableBg = palette.surface,
        mdTableHeadBg = palette.surfaceHover,
        reasoningBg = palette.surface,
        border = palette.border,
        divider = palette.border,
        subtleBg = palette.subtle,
        scrollbarThumb = palette.hint.copy(alpha = 0.38f),
        scrollbarThumbHover = palette.hint.copy(alpha = 0.56f),
    )

    /**
     * The built-in theme as Material roles, so the Material components in the
     * app paint from the web's colors. Each role takes the token a web
     * component in that position names:
     *
     * - the accent ([link]) is `primary`; a preset also fills `primaryContainer`
     *   with it, which keeps the two themes consistent for the Material
     *   components that still read a container;
     * - `onSurfaceVariant` is [hint], the web's secondary text;
     * - `surfaceContainerLow` is [toolCardBg]: the app uses it for cards, in the
     *   transcript and in settings. The web's light dialog is the canvas itself,
     *   so `dialogBg` cannot stand in for the first step the way a preset's
     *   mixed `dialog` does;
     * - `surfaceContainerHigh` is [secondaryBg], the web's quiet fill for the
     *   inactive chips and buttons the app paints with it. Material also reads
     *   that role for its dialog containers, which is why they are a quiet fill
     *   rather than [dialogBg] until they take that token explicitly.
     *   In OLED the fill is near-black, as the web's own surfaces are there;
     * - `outline` is [border] flattened onto the canvas: Material uses it for
     *   unfocused field and chip outlines, and for a switch's unchecked thumb,
     *   which needs an opaque color.
     *
     * Error roles keep Material's defaults: the web has no `--app-error` token,
     * only status colors picked per component.
     */
    fun toColorScheme(): ColorScheme {
        val base = if (isDark) darkColorScheme() else lightColorScheme()
        val contrast = if (isDark) Color.White else Color.Black
        return base.copy(
            primary = link,
            onPrimary = buttonText,
            primaryContainer = link,
            onPrimaryContainer = buttonText,
            secondary = hint,
            onSecondary = bg,
            secondaryContainer = secondaryBg,
            onSecondaryContainer = fg,
            tertiary = hint,
            onTertiary = bg,
            tertiaryContainer = subtleBg.compositeOver(bg),
            onTertiaryContainer = fg,
            background = bg,
            onBackground = fg,
            surface = bg,
            onSurface = fg,
            surfaceVariant = toolCardHoverBg,
            onSurfaceVariant = hint,
            surfaceContainerLowest = bg,
            surfaceContainerLow = toolCardBg,
            surfaceContainer = toolCardHoverBg,
            surfaceContainerHigh = secondaryBg,
            // One 19% step from the canvas, as under a preset: the unchecked
            // switch track and the inactive slider track read this role.
            surfaceContainerHighest = mixToward(bg, contrast, 0.19f),
            outline = border.compositeOver(bg),
            outlineVariant = border,
            inverseSurface = fg,
            inverseOnSurface = bg,
            inversePrimary = link,
        )
    }

    /**
     * The reading colors of markdown, code and diffs, for the views that
     * predate the token set. [HapiExtendedColors] keeps its own names.
     */
    fun toExtendedColors(): HapiExtendedColors = HapiExtendedColors(
        isDark = isDark,
        codeBackground = codeBg,
        codeHeaderBackground = codeHeaderBg,
        codeHeaderForeground = codeHeaderFg,
        inlineCodeBackground = inlineCodeBg,
        inlineCodeForeground = inlineCodeFg,
        blockquoteBackground = mdQuoteBg,
        blockquoteBar = mdQuoteBorder,
        blockquoteForeground = mdQuoteFg,
        tableBackground = mdTableBg,
        tableHeaderBackground = mdTableHeadBg,
        divider = divider,
        reasoningBackground = reasoningBg,
        diffAddBackground = diffAddedBg,
        diffAddText = diffAddedText,
        diffRemoveBackground = diffRemovedBg,
        diffRemoveText = diffRemovedText,
        // The web gives a hunk header no band of its own: it sits on the code
        // background.
        diffHunkBackground = codeBg,
        link = link,
        hint = hint,
        warning = badgeWarningText,
        textSecondary = toolCardSubtitle,
        cardSurface = toolCardBg,
        composerSurface = secondaryBg,
    )
}

/** The current theme's tokens; provided by [HapiTheme]. */
val LocalHapiTokens = staticCompositionLocalOf { HapiTokensLight }

/** `MaterialTheme.hapiTokens.chatUserBg` etc. -- provided by [HapiTheme]. */
val MaterialTheme.hapiTokens: HapiTokenSet
    @Composable
    @ReadOnlyComposable
    get() = LocalHapiTokens.current

/**
 * Per-channel sRGB mix in 8-bit steps, ties rounding up like the web client's
 * `Math.round`. (`androidx.compose.ui.graphics.lerp` interpolates in OkLab and
 * lands on visibly different colors.)
 */
private fun mixToward(from: Color, to: Color, weight: Float): Color = Color(
    red = mixChannel(from.red, to.red, weight),
    green = mixChannel(from.green, to.green, weight),
    blue = mixChannel(from.blue, to.blue, weight),
)

private fun mixChannel(from: Float, to: Float, weight: Float): Int =
    floor(from * 255f * (1f - weight) + to * 255f * weight + 0.5f).toInt()
