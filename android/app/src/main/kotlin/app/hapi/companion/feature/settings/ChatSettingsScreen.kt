package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatSurfaces
import app.hapi.companion.feature.chat.LocalChatSurfaceColors
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * Chat subpage of the settings hub (P2): the web `/settings/chat` page scoped
 * to this roadmap slice — the composer Enter behavior, the concise view, the
 * reasoning and exploration-group collapse defaults, three tool-card modes
 * with a live sample of each, composer toolbar customization, and the
 * tool-card / user-bubble surface presets or a custom hex.
 */
@Composable
fun SettingsChatScreen(
    viewModel: ChatSettingsViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsState()

    SettingsChatContent(
        settings = settings,
        onSetEnterBehavior = viewModel::setEnterBehavior,
        onSetReasoningCollapsed = viewModel::setReasoningCollapsed,
        onSetToolCardsCollapsed = viewModel::setToolCardsCollapsed,
        onSetToolGroupBackground = viewModel::setToolGroupBackground,
        onSetUserMessageBackground = viewModel::setUserMessageBackground,
        onSetConciseView = viewModel::setConciseView,
        onSetToolCardDisplayMode = viewModel::setToolCardDisplayMode,
        onUpdateComposerToolbarLayout = viewModel::updateComposerToolbarLayout,
        onResetComposerToolbarLayout = viewModel::resetComposerToolbarLayout,
        onBack = onBack,
    )
}

/** State-injected body of [SettingsChatScreen] — previewable without a VM. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsChatContent(
    settings: ChatSettings,
    onSetEnterBehavior: (ComposerEnterBehavior) -> Unit,
    onSetReasoningCollapsed: (Boolean) -> Unit,
    onSetToolCardsCollapsed: (Boolean) -> Unit,
    onSetToolGroupBackground: (ChatSurfaceColor) -> Unit,
    onSetUserMessageBackground: (ChatSurfaceColor) -> Unit,
    onSetConciseView: (Boolean) -> Unit,
    onBack: () -> Unit,
    onSetToolCardDisplayMode: (ToolCardDisplayMode) -> Unit = {},
    onUpdateComposerToolbarLayout: ((ComposerToolbarLayout) -> ComposerToolbarLayout) -> Unit = {},
    onResetComposerToolbarLayout: () -> Unit = {},
) {
    SettingsPage(
        title = stringResource(R.string.settings_category_chat),
        onBack = onBack,
        description = stringResource(R.string.settings_category_chat_summary),
    ) {
        SettingsSection(title = stringResource(R.string.settings_section_chat_input)) {
            ChoiceRow(
                label = stringResource(R.string.settings_chat_enter_behavior),
                options = ComposerEnterBehavior.entries.map {
                    ChatChoiceOption(label = stringResource(enterBehaviorLabelRes(it)), value = it)
                },
                selected = settings.enterBehavior,
                onSelect = onSetEnterBehavior,
            )
        }

        SettingsSection(title = stringResource(R.string.settings_section_chat_tools)) {
            // The web's first switch of this section (web `settings.chat.conciseView`).
            SwitchRow(
                label = stringResource(R.string.settings_chat_concise_view),
                description = stringResource(R.string.settings_chat_concise_view_description),
                checked = settings.conciseView,
                onCheckedChange = onSetConciseView,
            )
            SettingsDivider()
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_chat_tool_card_display),
                options = ToolCardDisplayMode.entries.map {
                    SettingsChoice(value = it, label = stringResource(toolCardDisplayModeLabelRes(it)))
                },
                selected = settings.toolCardDisplayMode,
                onSelect = onSetToolCardDisplayMode,
                columns = 3,
            )
            // web: the live preview sits under the three modes inside the same group.
            ToolCardDisplayModePreview(mode = settings.toolCardDisplayMode)
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_chat_reasoning_collapsed),
                description = stringResource(R.string.settings_chat_reasoning_collapsed_description),
                checked = settings.reasoningCollapsed,
                onCheckedChange = onSetReasoningCollapsed,
            )
            SettingsDivider()
            SettingsSwitchRow(
                label = stringResource(R.string.settings_chat_tool_cards_collapsed),
                description = stringResource(R.string.settings_chat_tool_cards_collapsed_description),
                checked = settings.toolCardsCollapsed,
                onCheckedChange = onSetToolCardsCollapsed,
                enabled = settings.toolCardDisplayMode != ToolCardDisplayMode.GROUPED,
            )
        }

        SettingsSection(title = stringResource(R.string.settings_section_chat_toolbar)) {
            ComposerToolbarLayoutSection(
                layout = settings.composerToolbarLayout,
                onChange = onUpdateComposerToolbarLayout,
                onReset = onResetComposerToolbarLayout,
            )
        }

        SettingsSection(title = stringResource(R.string.settings_section_chat_colors)) {
            ColorChoiceRow(
                label = stringResource(R.string.settings_chat_tool_group_background),
                selected = settings.toolGroupBackground,
                onSelect = onSetToolGroupBackground,
                defaultColor = MaterialTheme.hapiTokens.toolGroupBg,
            )
            SettingsDivider()
            ColorChoiceRow(
                label = stringResource(R.string.settings_chat_user_message_background),
                selected = settings.userMessageBackground,
                onSelect = onSetUserMessageBackground,
                defaultColor = MaterialTheme.hapiTokens.chatUserBg,
            )
        }
    }
}

// ------------------------------------------------------------- parts --
@Composable
private fun SwitchRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    description: String? = null,
) {
    SettingsSwitchRow(label = label, checked = checked, onCheckedChange = onCheckedChange, description = description)
}

private data class ChatChoiceOption<T>(val label: String, val value: T)

/** One-of-N choice under its label, in the web's grid (`SettingsChoiceGroup`). */
@Composable
private fun <T> ChoiceRow(
    label: String,
    options: List<ChatChoiceOption<T>>,
    selected: T,
    onSelect: (T) -> Unit,
) {
    SettingsChoiceGroup(
        label = label,
        options = options.map { SettingsChoice(value = it.value, label = it.label) },
        selected = selected,
        onSelect = onSelect,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ComposerToolbarLayoutSection(
    layout: ComposerToolbarLayout,
    onChange: ((ComposerToolbarLayout) -> ComposerToolbarLayout) -> Unit,
    onReset: () -> Unit,
) {
    SettingsChoiceGroup(
        label = stringResource(R.string.settings_chat_toolbar_mode),
        options = listOf(
            SettingsChoice(ComposerToolbarLayoutMode.LEFT, stringResource(R.string.settings_chat_toolbar_mode_left)),
            SettingsChoice(ComposerToolbarLayoutMode.CENTER, stringResource(R.string.settings_chat_toolbar_mode_center)),
            SettingsChoice(ComposerToolbarLayoutMode.RIGHT, stringResource(R.string.settings_chat_toolbar_mode_right)),
            SettingsChoice(ComposerToolbarLayoutMode.SPLIT, stringResource(R.string.settings_chat_toolbar_mode_split)),
        ),
        selected = layout.mode,
        onSelect = { mode -> onChange { it.copy(mode = mode) } },
        // web: `columns={4}` is `grid-cols-2 sm:grid-cols-4` — two cells on a
        // phone, four once the settings column is wide enough.
        columns = 4,
    )
    SettingsDivider()
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .testTag("chat-toolbar-layout-control"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.settings_chat_toolbar_items),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.hapiTokens.fg,
            )
            if (layout != ComposerToolbarLayout.DEFAULT) {
                HapiButton(
                    label = stringResource(R.string.settings_chat_toolbar_reset),
                    onClick = onReset,
                    variant = HapiButtonVariant.Outline,
                    size = HapiButtonSize.Small,
                )
            }
        }
        val split = layout.mode == ComposerToolbarLayoutMode.SPLIT
        val groups = if (split) listOf(
            ComposerToolbarGroup.LEFT to R.string.settings_chat_toolbar_group_left,
            ComposerToolbarGroup.RIGHT to R.string.settings_chat_toolbar_group_right,
            ComposerToolbarGroup.HIDDEN to R.string.settings_chat_toolbar_group_hidden,
        ) else listOf(
            ComposerToolbarGroup.LEFT to R.string.settings_chat_toolbar_group_visible,
            ComposerToolbarGroup.HIDDEN to R.string.settings_chat_toolbar_group_hidden,
        )
        // Placed items in their order, then anything a layout written elsewhere left out entirely — the editor
        // is the only way to put an action in the row, so no action may be missing from it (P6r: four new ids).
        (layout.left + layout.right + layout.hidden + ComposerToolbarLayout.ALL_ITEMS).distinct().forEach { item ->
            key(item) {
                val group = layout.groupOf(item)
                val order = layout.orderFor(item)
                val index = order.indexOf(item)
                val label = stringResource(toolbarItemLabelRes(item))
                Column(modifier = Modifier.fillMaxWidth()) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = label,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.hapiTokens.fg,
                        )
                        IconButton(
                            onClick = { onChange { it.moveByOffset(item, -1) } },
                            enabled = index > 0,
                        ) {
                            Icon(Icons.Filled.KeyboardArrowUp, stringResource(R.string.settings_chat_toolbar_move_up, label))
                        }
                        IconButton(
                            onClick = { onChange { it.moveByOffset(item, 1) } },
                            enabled = index in 0 until order.lastIndex,
                        ) {
                            Icon(Icons.Filled.KeyboardArrowDown, stringResource(R.string.settings_chat_toolbar_move_down, label))
                        }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((target, labelRes) in groups) {
                            val selected = group == target || (!split && group == ComposerToolbarGroup.RIGHT && target == ComposerToolbarGroup.LEFT)
                            FilterChip(
                                selected = selected,
                                onClick = { if (!selected) onChange { it.moveItem(item, target) } },
                                label = { Text(stringResource(labelRes)) },
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun toolbarItemLabelRes(item: ComposerToolbarItemId): Int = when (item) {
    ComposerToolbarItemId.ATTACHMENT -> R.string.settings_chat_toolbar_item_attachment
    ComposerToolbarItemId.SETTINGS -> R.string.settings_chat_toolbar_item_settings
    ComposerToolbarItemId.EXPAND -> R.string.settings_chat_toolbar_item_expand
    ComposerToolbarItemId.MODEL -> R.string.settings_chat_toolbar_item_model
    ComposerToolbarItemId.FAST -> R.string.settings_chat_toolbar_item_fast
    ComposerToolbarItemId.EFFORT -> R.string.settings_chat_toolbar_item_effort
    ComposerToolbarItemId.TERMINAL -> R.string.settings_chat_toolbar_item_terminal
    ComposerToolbarItemId.VOICE_MIC -> R.string.settings_chat_toolbar_item_voice_mic
    ComposerToolbarItemId.SCRATCHLIST -> R.string.settings_chat_toolbar_item_scratchlist
    ComposerToolbarItemId.SCHEDULE -> R.string.settings_chat_toolbar_item_schedule
    ComposerToolbarItemId.ABORT -> R.string.settings_chat_toolbar_item_abort
}

/**
 * Surface-color picker: the web's `ChatSurfaceColorControl` — a two-column
 * grid of the presets, each with a 12px dot of its color in front of the
 * name (the default option shows the color the theme gives that surface),
 * then the "Custom color" line with its hex picker (`<input type="color">`).
 * A custom choice lights no preset cell; the line shows its hex and swatch.
 */
@Composable
private fun ColorChoiceRow(
    label: String,
    selected: ChatSurfaceColor,
    onSelect: (ChatSurfaceColor) -> Unit,
    /** What the theme paints the surface when no preset is chosen (the default option's dot). */
    defaultColor: Color,
) {
    var pickerOpen by rememberSaveable { mutableStateOf(false) }
    val customLabel = stringResource(R.string.settings_chat_surface_custom)
    val customHex = selected.customHex
    Column {
        SettingsChoiceGroup(
            label = label,
            options = ChatSurfaceColor.presets.map { option ->
                SettingsChoice(value = option, label = stringResource(surfaceColorLabelRes(option)), dot = swatchColor(option, defaultColor))
            },
            selected = selected,
            onSelect = onSelect,
        )
        SettingsDivider()
        SettingsRow(
            label = customLabel,
            value = customHex?.uppercase(),
            onClick = { pickerOpen = true },
            modifier = Modifier
                .testTag("chat-surface-custom")
                .semantics { if (customHex != null) stateDescription = customHex },
            trailing = {
                ThemeColorSwatch(
                    customHex?.let { ThemeColor.parse(it) ?: ThemeColor.fromRgb(WEB_DEFAULT_PICKER_RGB) }
                        ?: ThemeColor.fromRgb(WEB_DEFAULT_PICKER_RGB),
                    Modifier.size(width = 36.dp, height = 28.dp),
                )
                Spacer(Modifier.width(12.dp))
                Icon(
                    imageVector = HapiIcons.Chevron,
                    contentDescription = null,
                    tint = MaterialTheme.hapiTokens.hint,
                    modifier = Modifier.size(16.dp),
                )
            },
        )
    }
    if (pickerOpen) {
        ThemeColorPicker(
            label = customLabel,
            // Web `getChatSurfaceColorPickerValue`: the custom hex, else its default picker color.
            initial = customHex?.let { ThemeColor.parse(it) ?: ThemeColor.fromRgb(WEB_DEFAULT_PICKER_RGB) }
                ?: ThemeColor.fromRgb(WEB_DEFAULT_PICKER_RGB),
            onDismiss = { pickerOpen = false },
            onPick = { color ->
                ChatSurfaceColor.custom(color.hex)?.let(onSelect)
                pickerOpen = false
            },
        )
    }
}

/** Web `DEFAULT_PICKER_COLOR` `#f2f4f6`: what an untouched custom picker shows. */
private const val WEB_DEFAULT_PICKER_RGB: Int = 0xF2F4F6

// ------------------------------------------------- tool card mode preview --

/** The web preview's sample command and its output (`ToolCardDisplayModePreview`). */
internal const val PREVIEW_TERMINAL_COMMAND = "bun run test:web -- toolGroups.test.ts"
internal const val PREVIEW_GIT_COMMAND = "git diff --stat"
internal const val PREVIEW_TERMINAL_OUTPUT = "12 tests passed"

/**
 * A compact port of the web's `ToolCardDisplayModePreview` under the three
 * tool-card modes: the caption and the mode's sentence, then a static sample
 * of what a finished tool call looks like in that mode — consecutive edits
 * folded into one group card, one card per call with the command only, or
 * one card per call with an output preview. The sample is drawn with the
 * transcript's own tokens and surface colors, so switching modes shows the
 * change at once without a conversation open.
 */
@Composable
internal fun ToolCardDisplayModePreview(mode: ToolCardDisplayMode, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(12.dp)
    Column(modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp)) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(tokens.bg)
                .border(1.dp, tokens.border, shape)
                .padding(10.dp)
                .testTag("tool-card-display-preview"),
        ) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = stringResource(R.string.settings_chat_tool_card_display_preview),
                    style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                    color = tokens.fg,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = stringResource(toolCardDisplayPreviewTextRes(mode)),
                    style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.sp),
                    color = MaterialTheme.hapi.hint,
                    textAlign = TextAlign.End,
                    modifier = Modifier
                        .weight(1.5f)
                        // web: `aria-live="polite"`, so the new sentence is read on a switch.
                        .semantics { liveRegion = LiveRegionMode.Polite }
                        .testTag("tool-card-display-preview-description"),
                )
            }
            Spacer(Modifier.height(8.dp))
            // web: the sample is keyed by the mode, so a switch redraws it whole.
            key(mode) {
                Column(Modifier.fillMaxWidth().testTag("tool-card-display-preview-content"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (mode) {
                        ToolCardDisplayMode.GROUPED -> PreviewGroupCard()
                        ToolCardDisplayMode.COMPACT -> {
                            PreviewTerminalCard(PREVIEW_TERMINAL_COMMAND, withOutput = false)
                            PreviewTerminalCard(PREVIEW_GIT_COMMAND, withOutput = false)
                        }
                        ToolCardDisplayMode.DETAILED -> PreviewTerminalCard(PREVIEW_TERMINAL_COMMAND, withOutput = true)
                    }
                }
            }
        }
    }
}

/** Two finished `CodexPatch` calls as the group card's header: its title, "Actions 2", "2 files". */
@Composable
private fun PreviewGroupCard() {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = RoundedCornerShape(20.dp),
        // The group surface: the theme's, or the user's chosen tool-group background.
        color = LocalChatSurfaceColors.current.toolGroup ?: tokens.toolGroupBg,
        modifier = Modifier.fillMaxWidth().testTag("tool-card-display-preview-grouped"),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                imageVector = HapiIcons.ToolDetails,
                contentDescription = null,
                tint = tokens.toolCardAccent,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = stringResource(R.string.chat_group_edit_files),
                style = HapiTypography.rowTitle,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 8.dp),
            )
            Spacer(Modifier.width(12.dp))
            PreviewPill(stringResource(R.string.chat_group_mobile_tool_count, 2))
            Spacer(Modifier.width(8.dp))
            PreviewPill(stringResource(R.string.chat_group_badge_files, 2))
        }
    }
}

/** One finished terminal call: the command, and in detailed mode a peek at its output. */
@Composable
private fun PreviewTerminalCard(command: String, withOutput: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.hapi.cardSurface,
        modifier = Modifier.fillMaxWidth().testTag(if (withOutput) "tool-card-display-preview-detailed" else "tool-card-display-preview-compact"),
    ) {
        Column {
            Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = HapiIcons.Terminal,
                    contentDescription = null,
                    tint = tokens.toolCardAccent,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = "$ $command",
                    style = HapiTypography.rowSubtitle.copy(fontFamily = HapiTypography.monoFamily),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).padding(start = 8.dp),
                )
            }
            if (withOutput) {
                Text(
                    text = PREVIEW_TERMINAL_OUTPUT,
                    style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                    color = MaterialTheme.hapi.textSecondary,
                    maxLines = 2,
                    modifier = Modifier
                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp)
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(MaterialTheme.hapi.codeBackground)
                        .padding(horizontal = 8.dp, vertical = 6.dp)
                        .testTag("tool-card-display-preview-output"),
                )
            }
        }
    }
}

/** Web `SummaryBadge`: a round pill on the subtle background, caption text in the hint color. */
@Composable
private fun PreviewPill(text: String) {
    Text(
        text = text,
        style = HapiTypography.caption,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        modifier = Modifier
            .background(MaterialTheme.hapiTokens.subtleBg, CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

private fun toolCardDisplayPreviewTextRes(mode: ToolCardDisplayMode): Int = when (mode) {
    ToolCardDisplayMode.GROUPED -> R.string.settings_chat_tool_card_display_preview_grouped
    ToolCardDisplayMode.COMPACT -> R.string.settings_chat_tool_card_display_preview_compact
    ToolCardDisplayMode.DETAILED -> R.string.settings_chat_tool_card_display_preview_detailed
}

/** Fixed dot per preset; the default option shows the surface's themed color. */
private fun swatchColor(option: ChatSurfaceColor, defaultColor: Color): Color = when (option) {
    ChatSurfaceColor.DEFAULT -> defaultColor
    ChatSurfaceColor.SOFT_BLUE -> ChatSurfaces.SOFT_BLUE_ACCENT
    ChatSurfaceColor.SOFT_GREEN -> ChatSurfaces.SOFT_GREEN_ACCENT
    ChatSurfaceColor.SOFT_YELLOW -> ChatSurfaces.SOFT_YELLOW_ACCENT
    else -> ChatSurfaces.parseHex(option.customHex.orEmpty()) ?: defaultColor
}

internal fun enterBehaviorLabelRes(behavior: ComposerEnterBehavior): Int = when (behavior) {
    ComposerEnterBehavior.SEND -> R.string.settings_chat_enter_send
    ComposerEnterBehavior.NEWLINE -> R.string.settings_chat_enter_newline
}

private fun toolCardDisplayModeLabelRes(mode: ToolCardDisplayMode): Int = when (mode) {
    ToolCardDisplayMode.GROUPED -> R.string.settings_chat_tool_card_display_grouped
    ToolCardDisplayMode.COMPACT -> R.string.settings_chat_tool_card_display_compact
    ToolCardDisplayMode.DETAILED -> R.string.settings_chat_tool_card_display_detailed
}

private fun surfaceColorLabelRes(option: ChatSurfaceColor): Int = when (option) {
    ChatSurfaceColor.DEFAULT -> R.string.settings_chat_surface_default
    ChatSurfaceColor.SOFT_BLUE -> R.string.settings_chat_surface_soft_blue
    ChatSurfaceColor.SOFT_GREEN -> R.string.settings_chat_surface_soft_green
    ChatSurfaceColor.SOFT_YELLOW -> R.string.settings_chat_surface_soft_yellow
    else -> R.string.settings_chat_surface_custom
}
