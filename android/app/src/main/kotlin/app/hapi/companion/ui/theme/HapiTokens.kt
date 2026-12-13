// GENERATED FILE — DO NOT EDIT.
//
// The web client's built-in themes, read from web/src/index.css (:root,
// [data-theme="dark"], [data-theme="oled"]). Regenerate from the repo root with
// `bun run gen:tokens`, which also appends the palette colors of the installed
// Tailwind. Two suites go red when this file drifts from the web:
// web `src/hooks/designTokens.test.ts`, and `HapiTokensParityTest`, which checks
// every value below against shared/tokens/hapi-tokens.json. Where the web
// uses each palette color is in the comment above it.
//
// Each property is the CSS custom property without its --app- prefix, in camel
// case: --app-chat-user-bg is `chatUserBg`. Values are what a browser resolves
// outside Telegram (a --tg-theme-* reference falls back to its second argument).
package app.hapi.companion.ui.theme

import androidx.compose.ui.graphics.Color

/** `:root` — the light theme. */
internal val HapiTokensLight: HapiTokenSet = HapiTokenSet(
    isDark = false,
    bg = Color(0xFFFFFFFF),
    fg = Color(0xFF111827),
    hint = Color(0xFF6B7280),
    link = Color(0xFF111827),
    button = Color(0xFF111827),
    buttonText = Color(0xFFFFFFFF),
    bannerBg = Color(0xFF111827),
    bannerText = Color(0xFFFFFFFF),
    secondaryBg = Color(0xFFF3F4F6),
    dialogBg = Color(0xFFFFFFFF),
    chatUserBg = Color(0xFFF2F4F6),
    chatUserSurfaceBg = Color(0xFFF2F4F6),
    chatUserFg = Color(0xFF24292F),
    chatUserChipBg = Color(0xFFDBEAFE),
    chatUserChipFg = Color(0xFF1447E6),
    chatUserChipActionBg = Color(0xFF1D4ED8),
    chatUserChipActionFg = Color(0xFFBFDBFE),
    chatUserChipActionHoverFg = Color(0xFFFECACA),
    toolCardBg = Color(0xFFF2F4F6),
    toolGroupBg = Color(0xFFF2F4F6),
    toolCardHoverBg = Color(0xFFE9EDF2),
    toolCardAccent = Color(0xFF7B8491),
    toolCardMutedActionFg = Color(0xFFAEB4BD),
    toolCardSubtitle = Color(0xFF6B7280),
    codeHeaderBg = Color(0xFFECEFF2),
    codeHeaderFg = Color(0xFF717784),
    codeCopyHoverBg = Color(0x0F111827),
    inlineCodeBorder = Color(0x00000000),
    inlineCodeFg = Color(0xFF2D333B),
    mdQuoteBg = Color(0xFFF1F3F5),
    mdQuoteBorder = Color(0xFFC9D0D8),
    mdQuoteFg = Color(0xFF525965),
    mdTableBg = Color(0xFFF5F6F7),
    mdTableHeadBg = Color(0xFFECEFF2),
    reasoningBg = Color(0xFFF2F4F6),
    mermaidNodeFill = Color(0xFFF8FBFF),
    mermaidNodeBorder = Color(0xFFB8CDFD),
    mermaidClusterFill = Color(0xFFEEF4FF),
    mermaidText = Color(0xFF2D333B),
    linkMuted = Color(0x2E111827),
    scrollbarThumb = Color(0x576B7280),
    scrollbarThumbHover = Color(0x806B7280),
    searchMatchBg = Color(0xFFFEF3C7),
    searchMatchFg = Color(0xFF78350F),
    searchMatchOutline = Color(0xFFD97706),
    border = Color(0x140F172A),
    divider = Color(0x140F172A),
    subtleBg = Color(0x0A0F172A),
    codeBg = Color(0xFFF5F6F7),
    inlineCodeBg = Color(0xFFEBECEF),
    diffAddedBg = Color(0xFFE6FFED),
    diffAddedText = Color(0xFF24292E),
    diffRemovedBg = Color(0xFFFFEEF0),
    diffRemovedText = Color(0xFF24292E),
    gitStagedColor = Color(0xFF34C759),
    gitUnstagedColor = Color(0xFFFF9500),
    gitDeletedColor = Color(0xFFFF3B30),
    gitRenamedColor = Color(0xFF2563EB),
    gitUntrackedColor = Color(0xFF8E8E93),
    badgeWarningBg = Color(0x33F59E0B),
    badgeWarningText = Color(0xFFB45309),
    badgeWarningBorder = Color(0x4DF59E0B),
    badgeSuccessBg = Color(0x3322C55E),
    badgeSuccessText = Color(0xFF15803D),
    badgeSuccessBorder = Color(0x4D22C55E),
    badgeErrorBg = Color(0x2EEF4444),
    badgeErrorText = Color(0xFFB91C1C),
    badgeErrorBorder = Color(0x4DEF4444),
)

/** `[data-theme="dark"]`. */
internal val HapiTokensDark: HapiTokenSet = HapiTokenSet(
    isDark = true,
    bg = Color(0xFF1C1C1E),
    fg = Color(0xFFFFFFFF),
    hint = Color(0xFF8E8E93),
    link = Color(0xFFFFFFFF),
    button = Color(0xFFFFFFFF),
    buttonText = Color(0xFF111827),
    bannerBg = Color(0xFF3A3A3C),
    bannerText = Color(0xFFFFFFFF),
    secondaryBg = Color(0xFF2C2C2E),
    dialogBg = Color(0xFF202226),
    chatUserBg = Color(0xFF2B2F34),
    chatUserSurfaceBg = Color(0xFF2B2F34),
    chatUserFg = Color(0xFFF5F7FA),
    chatUserChipBg = Color(0x382563EB),
    chatUserChipFg = Color(0xFF93C5FD),
    chatUserChipActionBg = Color(0xFF171F32),
    chatUserChipActionFg = Color(0xFF7088AA),
    chatUserChipActionHoverFg = Color(0xFFF87171),
    toolCardBg = Color(0xFF2B2F34),
    toolGroupBg = Color(0xFF2B2F34),
    toolCardHoverBg = Color(0xFF343A41),
    toolCardAccent = Color(0xFFB8C0CB),
    toolCardMutedActionFg = Color(0xFF7F8792),
    toolCardSubtitle = Color(0xFFB3BAC5),
    codeHeaderBg = Color(0xFF353B43),
    codeHeaderFg = Color(0xFFC4CBD6),
    codeCopyHoverBg = Color(0x14FFFFFF),
    inlineCodeBorder = Color(0x00000000),
    inlineCodeFg = Color(0xFFF5F7FA),
    mdQuoteBg = Color(0xFF31363D),
    mdQuoteBorder = Color(0xFF6B7481),
    mdQuoteFg = Color(0xFFD7DDE6),
    mdTableBg = Color(0xFF2A2F35),
    mdTableHeadBg = Color(0xFF353B43),
    reasoningBg = Color(0xFF2B3036),
    mermaidNodeFill = Color(0xFF323843),
    mermaidNodeBorder = Color(0xFF7AA2FF),
    mermaidClusterFill = Color(0xFF2D3440),
    mermaidText = Color(0xFFEDF1F5),
    linkMuted = Color(0x33FFFFFF),
    scrollbarThumb = Color(0x47C4CBD6),
    scrollbarThumbHover = Color(0x6BC4CBD6),
    searchMatchBg = Color(0x4DFACC15),
    searchMatchFg = Color(0xFFFEF08A),
    searchMatchOutline = Color(0xFFFACC15),
    border = Color(0x14FFFFFF),
    divider = Color(0x14FFFFFF),
    subtleBg = Color(0x0DFFFFFF),
    codeBg = Color(0xFF2A2F35),
    inlineCodeBg = Color(0xFF383E47),
    diffAddedBg = Color(0xFF0D2E1F),
    diffAddedText = Color(0xFFC9D1D9),
    diffRemovedBg = Color(0xFF3F1B23),
    diffRemovedText = Color(0xFFC9D1D9),
    gitStagedColor = Color(0xFF4ADE80),
    gitUnstagedColor = Color(0xFFF59E0B),
    gitDeletedColor = Color(0xFFF87171),
    gitRenamedColor = Color(0xFF60A5FA),
    gitUntrackedColor = Color(0xFF9CA3AF),
    badgeWarningBg = Color(0x33FBBF24),
    badgeWarningText = Color(0xFFFBBF24),
    badgeWarningBorder = Color(0x4DFBBF24),
    badgeSuccessBg = Color(0x334ADE80),
    badgeSuccessText = Color(0xFF4ADE80),
    badgeSuccessBorder = Color(0x4D4ADE80),
    badgeErrorBg = Color(0x33F87171),
    badgeErrorText = Color(0xFFFCA5A5),
    badgeErrorBorder = Color(0x59F87171),
)

/** `[data-theme="oled"]` — the pure-black canvas. */
internal val HapiTokensOled: HapiTokenSet = HapiTokenSet(
    isDark = true,
    bg = Color(0xFF000000),
    fg = Color(0xFFF5F5F7),
    hint = Color(0xFF8E8E93),
    link = Color(0xFF4EA1FF),
    button = Color(0xFF4EA1FF),
    buttonText = Color(0xFF000000),
    bannerBg = Color(0xFF1A1A1C),
    bannerText = Color(0xFFF5F5F7),
    secondaryBg = Color(0xFF0A0A0B),
    dialogBg = Color(0xFF0C0C0E),
    chatUserBg = Color(0xFF141414),
    chatUserSurfaceBg = Color(0xFF141414),
    chatUserFg = Color(0xFFF5F7FA),
    chatUserChipBg = Color(0x2E4EA1FF),
    chatUserChipFg = Color(0xFF8FC4FF),
    chatUserChipActionBg = Color(0xFF0D1428),
    chatUserChipActionFg = Color(0xFF7088AA),
    chatUserChipActionHoverFg = Color(0xFFF87171),
    toolCardBg = Color(0xFF0E0E10),
    toolGroupBg = Color(0xFF0E0E10),
    toolCardHoverBg = Color(0xFF161618),
    toolCardAccent = Color(0xFFB8C0CB),
    toolCardMutedActionFg = Color(0xFF6B6F78),
    toolCardSubtitle = Color(0xFF9AA0AA),
    codeHeaderBg = Color(0xFF161618),
    codeHeaderFg = Color(0xFFC4CBD6),
    codeCopyHoverBg = Color(0x14FFFFFF),
    inlineCodeBorder = Color(0x00000000),
    inlineCodeFg = Color(0xFFF5F7FA),
    mdQuoteBg = Color(0xFF131316),
    mdQuoteBorder = Color(0xFF3A3A40),
    mdQuoteFg = Color(0xFFD7DDE6),
    mdTableBg = Color(0xFF0E0E10),
    mdTableHeadBg = Color(0xFF161618),
    reasoningBg = Color(0xFF0E0E10),
    mermaidNodeFill = Color(0xFF16181D),
    mermaidNodeBorder = Color(0xFF4EA1FF),
    mermaidClusterFill = Color(0xFF101216),
    mermaidText = Color(0xFFEDF1F5),
    linkMuted = Color(0x38FFFFFF),
    scrollbarThumb = Color(0x3DC4CBD6),
    scrollbarThumbHover = Color(0x66C4CBD6),
    searchMatchBg = Color(0x47FACC15),
    searchMatchFg = Color(0xFFFEF08A),
    searchMatchOutline = Color(0xFFFACC15),
    border = Color(0x1FFFFFFF),
    divider = Color(0x1AFFFFFF),
    subtleBg = Color(0x0FFFFFFF),
    codeBg = Color(0xFF0E0E10),
    inlineCodeBg = Color(0xFF1A1A1D),
    diffAddedBg = Color(0xFF07251A),
    diffAddedText = Color(0xFFC9D1D9),
    diffRemovedBg = Color(0xFF2C1217),
    diffRemovedText = Color(0xFFC9D1D9),
    gitStagedColor = Color(0xFF4ADE80),
    gitUnstagedColor = Color(0xFFF59E0B),
    gitDeletedColor = Color(0xFFF87171),
    gitRenamedColor = Color(0xFF60A5FA),
    gitUntrackedColor = Color(0xFF9CA3AF),
    badgeWarningBg = Color(0x29FBBF24),
    badgeWarningText = Color(0xFFFBBF24),
    badgeWarningBorder = Color(0x47FBBF24),
    badgeSuccessBg = Color(0x294ADE80),
    badgeSuccessText = Color(0xFF4ADE80),
    badgeSuccessBorder = Color(0x474ADE80),
    badgeErrorBg = Color(0x29F87171),
    badgeErrorText = Color(0xFFFCA5A5),
    badgeErrorBorder = Color(0x4DF87171),
)

/**
 * Tailwind palette colors the web names by utility (`bg-amber-500`), the same
 * in every theme: --color-<name> of the installed Tailwind's theme.css, as sRGB.
 */
internal object HapiPalette {
    /** The web's `blue-500`: StatusBar.tsx: an informational permission mode. */
    val blue500 = Color(0xFF2B7FFF)

    /** The web's `red-500`: StatusBar.tsx: a dangerous permission mode and 90% of the context used; usage.tsx: 5% or less of a quota left. */
    val red500 = Color(0xFFFB2C36)

    /** The web's `amber-500`: StatusBar.tsx: a warning permission mode and 70% of the context used; SessionRowSummary.tsx: a model error; usage.tsx: 20% or less of a quota left. */
    val amber500 = Color(0xFFFE9A00)

    /** The web's `red-600`: ToolCard.tsx: a tool that failed. */
    val red600 = Color(0xFFE7000B)

    /** The web's `red-400`: machines.tsx: a rename the hub refused, in a dark theme (`dark:text-red-400`). */
    val red400 = Color(0xFFFF6467)

    /** The web's `amber-600`: ToolCard.tsx: a tool waiting for the model. */
    val amber600 = Color(0xFFE17100)

    /** The web's `emerald-600`: ToolCard.tsx: a tool that finished. */
    val emerald600 = Color(0xFF009966)

    /** The web's `emerald-500`: ModelErrorBanner.tsx: a recovered model error (its border at 40%, its ground at a tenth); WorkflowView.tsx, PluginManagerView.tsx: a completed count (ground at a tenth); GoalView.tsx: a complete goal (ground at a tenth). */
    val emerald500 = Color(0xFF00BC7D)

    /** The web's `emerald-700`: ModelErrorBanner.tsx: the title of a recovered model error, in a light theme; WorkflowView.tsx, PluginManagerView.tsx: a completed count; GoalView.tsx: a complete goal. */
    val emerald700 = Color(0xFF007A55)

    /** The web's `emerald-400`: ModelErrorBanner.tsx: the title of a recovered model error, in a dark theme. */
    val emerald400 = Color(0xFF00D492)

    /** The web's `emerald-300`: WorkflowView.tsx, PluginManagerView.tsx: a completed count, in a dark theme; GoalView.tsx: a complete goal, in a dark theme. */
    val emerald300 = Color(0xFF5EE9B5)

    /** The web's `amber-400`: ModelErrorBanner.tsx: the title of an unrecovered model error, in a dark theme. */
    val amber400 = Color(0xFFFFB900)

    /** The web's `amber-300`: ModelErrorBanner.tsx: the bridge words, in a dark theme; PluginManagerView.tsx: a restart-required change; GoalView.tsx: a paused or limited goal, in a dark theme. */
    val amber300 = Color(0xFFFFD230)

    /** The web's `blue-700`: GoalView.tsx: an active goal. */
    val blue700 = Color(0xFF1447E6)

    /** The web's `blue-300`: GoalView.tsx: an active goal, in a dark theme. */
    val blue300 = Color(0xFF8EC5FF)

    /** The web's `green-500`: MessageActions.tsx: the check after copying. */
    val green500 = Color(0xFF00C950)

    /** The web's `sky-500`: ToolGroupCard.tsx: the background of a group's "running" badges, at a tenth. */
    val sky500 = Color(0xFF00A6F4)

    /** The web's `sky-600`: ToolGroupCard.tsx: a group's "running" badges. */
    val sky600 = Color(0xFF0084D1)

    /** The web's `amber-700`: ToolGroupCard.tsx: a group's "pending" badges. */
    val amber700 = Color(0xFFBB4D00)

    /** The web's `red-50`: ConfirmDialog.tsx, RenameSessionDialog.tsx: the background of what a dialog says of a confirm that failed, in a light theme. */
    val red50 = Color(0xFFFEF2F2)

    /** The web's `red-900`: ConfirmDialog.tsx, RenameSessionDialog.tsx: the background of what a dialog says of a confirm that failed, in a dark theme, at a fifth. */
    val red900 = Color(0xFF82181A)

    /** The web's `red-300`: HappyComposer.tsx: the border of the action on the composer's line about a send it could not make. */
    val red300 = Color(0xFFFFA2A2)

    /** The web's `red-700`: HappyComposer.tsx: that action's label. */
    val red700 = Color(0xFFC10007)
}
