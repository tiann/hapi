package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.fcm.BadgeNotificationStatus
import app.hapi.companion.feature.terminal.TerminalFontSizes
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.theme.LocalThemeColors
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.ThemeColorKey
import app.hapi.companion.ui.theme.ThemeColors
import app.hapi.companion.ui.theme.hapiTokens
import java.io.IOException
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

/**
 * Display subpage of the settings hub (P2): the web `/settings/display` page
 * scoped to this roadmap slice — session-list preferences (preview limit,
 * pin-in-progress, status mode), the eleven session-header metadata switches,
 * the font-scale tiers, and per-appearance custom colors. Appearance mode,
 * presets, and Material You stay on the General subpage.
 *
 * The "Active sessions only" switch is gone (P6b, as on Web): the lens lives
 * in the session list's own menu, and the old preference key is only read as
 * backup/migration input.
 */
@Composable
fun SettingsDisplayScreen(
    viewModel: DisplayViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsState()
    val graph = LocalAppGraph.current
    val colors = LocalThemeColors.current
    val terminalSize by graph.terminalFontPrefs.sizeSp.collectAsState(initial = TerminalFontSizes.DEFAULT)
    val context = LocalContext.current
    val notificationAccess = LocalBadgeNotificationAccess.current

    SettingsDisplayContent(
        settings = settings,
        onSetSessionPreviewLimit = viewModel::setSessionPreviewLimit,
        onSetPinInProgressSessions = viewModel::setPinInProgressSessions,
        onSetPinInProgressMode = viewModel::setPinInProgressMode,
        onSetKeepUnreadSessionsVisible = viewModel::setKeepUnreadSessionsVisible,
        onSetCompactRows = viewModel::setCompactRows,
        onSetShowPresenceBadge = viewModel::setShowPresenceBadge,
        onSetSmoothIndicators = { enabled ->
            graph.scope.launch { graph.displayPrefs.update { it.copy(smoothIndicators = enabled) } }
        },
        onSetEagerLoading = viewModel::setEagerLoading,
        onSetBaselineMode = viewModel::setBaselineMode,
        onSetAppBadgeEnabled = { enabled ->
            viewModel.setAppBadgeEnabled(enabled)
            if (enabled) notificationAccess.requestPermission()
        },
        badgeNotificationStatus = notificationAccess.status,
        onOpenBadgeNotificationSettings = { openBadgeNotificationSettings(context) },
        terminalFontSize = terminalSize,
        onSetTerminalFontSize = graph.terminalFontPrefs::save,
        onSetSessionListStatusMode = viewModel::setSessionListStatusMode,
        onSetStatusStackMode = viewModel::setStatusStackMode,
        onSetFontScale = viewModel::setFontScale,
        onSetHeaderMetadata = viewModel::setHeaderMetadata,
        onBack = onBack,
        appearanceColors = {
            SettingsThemeColors(
                colors = colors,
                onSetColor = { key, color ->
                    graph.scope.launch { graph.themePrefs.setColor(colors.appearance, key, color) }
                },
                onResetColor = { key ->
                    graph.scope.launch { graph.themePrefs.resetColor(colors.appearance, key) }
                },
                onResetAll = {
                    graph.scope.launch { graph.themePrefs.resetAllColors(colors.appearance) }
                },
            )
        },
    )
}

/** State-injected body of [SettingsDisplayScreen] — previewable without a VM. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsDisplayContent(
    settings: DisplaySettings,
    onSetSessionPreviewLimit: (Int) -> Unit,
    onSetPinInProgressSessions: (Boolean) -> Unit,
    onSetSessionListStatusMode: (SessionListStatusMode) -> Unit,
    onSetFontScale: (AppFontScale) -> Unit,
    onSetHeaderMetadata: (SessionHeaderMetadata) -> Unit,
    onBack: () -> Unit,
    onSetPinInProgressMode: (PinInProgressMode) -> Unit = { onSetPinInProgressSessions(it != PinInProgressMode.OFF) },
    onSetKeepUnreadSessionsVisible: (Boolean) -> Unit = {},
    onSetCompactRows: (Boolean) -> Unit = {},
    onSetShowPresenceBadge: (Boolean) -> Unit = {},
    onSetSmoothIndicators: (Boolean) -> Unit = {},
    onSetEagerLoading: (Boolean) -> Unit = {},
    onSetBaselineMode: (Boolean) -> Unit = {},
    onSetAppBadgeEnabled: (Boolean) -> Unit = {},
    onSetStatusStackMode: (StatusStackMode) -> Unit = {},
    badgeNotificationStatus: BadgeNotificationStatus = BadgeNotificationStatus.UNAVAILABLE,
    onOpenBadgeNotificationSettings: () -> Boolean = { false },
    terminalFontSize: Int? = null,
    onSetTerminalFontSize: suspend (Int) -> Unit = {},
    appearanceColors: (@Composable () -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    var showManualBadgePath by rememberSaveable { mutableStateOf(false) }
    SettingsPage(
        title = stringResource(R.string.settings_category_display),
        onBack = onBack,
        description = stringResource(R.string.settings_category_display_summary),
    ) {
        appearanceColors?.invoke()

        SettingsSection(title = stringResource(R.string.settings_section_display_sessions)) {
            StepperRow(
                label = stringResource(R.string.settings_display_preview_limit),
                description = stringResource(R.string.settings_display_preview_limit_description),
                value = settings.sessionPreviewLimit,
                onValueChange = onSetSessionPreviewLimit,
            )
            SettingsDivider()
            SettingsSwitchRow(
                label = stringResource(R.string.settings_display_app_badge),
                description = stringResource(R.string.settings_display_app_badge_description),
                modifier = Modifier.testTag("settings-app-badge"),
                checked = settings.appBadgeEnabled,
                onCheckedChange = { enabled ->
                    if (!enabled) showManualBadgePath = false
                    onSetAppBadgeEnabled(enabled)
                },
            )
            if (settings.appBadgeEnabled) {
                SettingsDivider()
                val reason = when (badgeNotificationStatus) {
                    BadgeNotificationStatus.AVAILABLE, BadgeNotificationStatus.UNAVAILABLE -> null
                    BadgeNotificationStatus.PERMISSION_REQUIRED -> R.string.settings_notification_entry_permission_required
                    BadgeNotificationStatus.APP_BLOCKED -> R.string.settings_notification_entry_app_blocked
                    BadgeNotificationStatus.CHANNEL_BLOCKED -> R.string.settings_notification_entry_channel_blocked
                    BadgeNotificationStatus.CHANNEL_BADGES_DISABLED -> R.string.settings_notification_entry_channel_badges_disabled
                }
                SettingsLinkRow(
                    label = stringResource(R.string.settings_notification_entry_title),
                    description = reason?.let { stringResource(it) },
                    modifier = Modifier.testTag("settings-app-badge-notification-entry"),
                    onClick = { showManualBadgePath = !onOpenBadgeNotificationSettings() },
                )
                if (showManualBadgePath) {
                    Text(
                        text = stringResource(R.string.settings_notification_entry_manual_path, stringResource(R.string.channel_app_badge)),
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                            .testTag("settings-app-badge-notification-manual-path"),
                    )
                }
            }
            SettingsDivider()
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_display_pin_in_progress),
                description = stringResource(R.string.settings_display_pin_in_progress_description),
                options = PinInProgressMode.entries.map {
                    SettingsChoice(value = it, label = stringResource(pinInProgressModeLabelRes(it)))
                },
                selected = settings.pinInProgressMode,
                onSelect = onSetPinInProgressMode,
                columns = 3,
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_keep_unread),
                description = stringResource(R.string.settings_display_keep_unread_description),
                checked = settings.keepUnreadSessionsVisible,
                onCheckedChange = onSetKeepUnreadSessionsVisible,
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_compact_rows),
                description = stringResource(R.string.settings_display_compact_rows_description),
                checked = settings.compactRows,
                onCheckedChange = onSetCompactRows,
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_show_presence_badge),
                description = stringResource(R.string.settings_display_show_presence_badge_description),
                checked = settings.showPresenceBadge,
                onCheckedChange = onSetShowPresenceBadge,
            )
            SettingsDivider()
            SettingsSwitchRow(
                label = stringResource(R.string.settings_display_smooth_indicators),
                description = stringResource(R.string.settings_display_smooth_indicators_description),
                checked = settings.smoothIndicators,
                onCheckedChange = onSetSmoothIndicators,
                modifier = Modifier.testTag("settings-smooth-indicators"),
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_eager_loading),
                description = stringResource(R.string.settings_display_eager_loading_description),
                checked = settings.eagerLoading,
                onCheckedChange = onSetEagerLoading,
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_baseline_mode),
                description = stringResource(R.string.settings_display_baseline_mode_description),
                checked = settings.baselineMode,
                onCheckedChange = onSetBaselineMode,
            )
            SettingsDivider()
            ChoiceRow(
                label = stringResource(R.string.settings_display_status_mode),
                // Web `display.tsx:199`: the group's long sentence lists every hint the
                // detailed mode adds — "Standard"/"Detailed" alone say nothing about which.
                description = stringResource(R.string.settings_display_status_mode_description),
                options = SessionListStatusMode.entries.map {
                    ChoiceOption(label = stringResource(statusModeLabelRes(it)), value = it)
                },
                selected = settings.sessionListStatusMode,
                onSelect = onSetSessionListStatusMode,
            )
        }

        // Web `display.tsx:209` — a section of its own, right after the session list's:
        // where the status column sits. `hideLabel`: the section's title already names
        // the group, and the sentence under it explains both choices.
        SettingsSection(
            title = stringResource(R.string.settings_display_status_stack),
            description = stringResource(R.string.settings_display_status_stack_description),
        ) {
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_display_status_stack),
                showLabel = false,
                options = StatusStackMode.entries.map {
                    SettingsChoice(value = it, label = stringResource(statusStackModeLabelRes(it)))
                },
                selected = settings.statusStackMode,
                onSelect = onSetStatusStackMode,
                modifier = Modifier.testTag("settings-status-stack"),
            )
        }

        // web: the switches in its order — labels, agent, project, machine,
        // active time, model, effort, fast mode, created, updated, worktree.
        SettingsSection(
            title = stringResource(R.string.settings_section_header_metadata),
            description = stringResource(R.string.settings_section_header_metadata_description),
        ) {
            val meta = settings.headerMetadata
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_show_labels),
                checked = meta.showLabels,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(showLabels = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_agent),
                checked = meta.agent,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(agent = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_project),
                checked = meta.project,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(project = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_machine),
                checked = meta.machine,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(machine = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_last_active),
                checked = meta.lastActive,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(lastActive = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_model),
                checked = meta.model,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(model = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_reasoning),
                checked = meta.reasoning,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(reasoning = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_fast_mode),
                checked = meta.fastMode,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(fastMode = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_created_at),
                checked = meta.createdAt,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(createdAt = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_updated_at),
                checked = meta.updatedAt,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(updatedAt = it)) },
            )
            SettingsDivider()
            SwitchRow(
                label = stringResource(R.string.settings_display_meta_worktree),
                checked = meta.worktree,
                onCheckedChange = { onSetHeaderMetadata(meta.copy(worktree = it)) },
            )
        }

        SettingsSection(title = stringResource(R.string.settings_section_display_typography)) {
            // web: the six sizes in one row of 12px cells (`columns={6}`).
            ChoiceRow(
                label = stringResource(R.string.settings_display_font_scale),
                options = AppFontScale.entries.map { ChoiceOption(label = it.label, value = it) },
                selected = settings.fontScale,
                onSelect = onSetFontScale,
                columns = 6,
            )
            if (terminalFontSize != null) {
                SettingsDivider()
                ChoiceRow(
                    label = stringResource(R.string.settings_display_terminal_font_size),
                    options = TerminalFontSizes.values.map { ChoiceOption(label = stringResource(R.string.settings_display_terminal_font_option, it), value = it) },
                    selected = terminalFontSize,
                    onSelect = { size ->
                        scope.launch {
                            try {
                                onSetTerminalFontSize(size)
                            } catch (_: IOException) {
                                // The row still reflects the last persisted selection.
                            }
                        }
                    },
                    columns = TerminalFontSizes.values.size,
                )
            }
        }
    }
}

@Composable
internal fun SettingsThemeColors(
    colors: ThemeColors,
    onSetColor: (ThemeColorKey, ThemeColor) -> Unit,
    onResetColor: (ThemeColorKey) -> Unit,
    onResetAll: () -> Unit,
): Unit = key(colors.appearance) {
    // A picker opened before a system appearance switch must not save into the new group.
    var pickerKey by rememberSaveable { mutableStateOf<ThemeColorKey?>(null) }
    var expandedByUser by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val customized = colors.overrides.isNotEmpty()
    val expanded = expandedByUser ?: customized

    SettingsCard {
        SettingsRow(
            label = stringResource(R.string.settings_display_theme_colors_title),
            description = stringResource(R.string.settings_display_theme_colors_description),
            value = stringResource(
                if (customized) R.string.settings_display_theme_colors_customized
                else R.string.settings_display_theme_colors_expand,
            ),
            modifier = Modifier.testTag("theme-colors-toggle"),
            onClick = { expandedByUser = !expanded },
        )
        if (expanded) {
            if (customized) {
                SettingsDivider()
                Box(Modifier.fillMaxWidth().padding(end = 12.dp), contentAlignment = Alignment.CenterEnd) {
                    TextButton(onClick = onResetAll, modifier = Modifier.testTag("theme-colors-reset-all")) {
                        Text(stringResource(R.string.settings_display_theme_colors_reset_all))
                    }
                }
            }
            for (colorKey in ThemeColorKey.entries) {
                val value = colors.pickerValue(colorKey)
                SettingsDivider()
                SettingsRow(
                    label = stringResource(colorKey.labelRes()),
                    modifier = Modifier.testTag("theme-color-${colorKey.storageKey}")
                        .semantics { stateDescription = value.hex },
                    onClick = { pickerKey = colorKey },
                    trailing = {
                        if (colorKey in colors.overrides) {
                            TextButton(
                                onClick = { onResetColor(colorKey) },
                                modifier = Modifier.testTag("theme-color-reset-${colorKey.storageKey}"),
                            ) { Text(stringResource(R.string.settings_display_theme_colors_reset)) }
                        }
                        ThemeColorSwatch(value, Modifier.size(width = 36.dp, height = 28.dp))
                    },
                )
            }
        }
    }

    val colorKey = pickerKey
    if (colorKey != null) {
        ThemeColorPicker(
            label = stringResource(colorKey.labelRes()),
            initial = colors.pickerValue(colorKey),
            onDismiss = { pickerKey = null },
            onPick = { color ->
                onSetColor(colorKey, color)
                pickerKey = null
            },
        )
    }
}

/** Visual RGB controls and precise hex entry for the same opaque color (the chat surface colors reuse it too). */
@Composable
internal fun ThemeColorPicker(label: String, initial: ThemeColor, onDismiss: () -> Unit, onPick: (ThemeColor) -> Unit) {
    var draft by rememberSaveable { mutableStateOf(initial.hex) }
    var lastRgb by rememberSaveable { mutableStateOf(initial.rgb) }
    val parsed = ThemeColor.parse(draft)
    val update: (String) -> Unit = { next ->
        draft = next
        ThemeColor.parse(next)?.let { lastRgb = it.rgb }
    }
    val save: () -> Unit = { parsed?.let(onPick) }
    HapiAlertDialog(
        title = { Text(label) },
        onDismissRequest = onDismiss,
        content = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ThemeColorSwatch(ThemeColor.fromRgb(lastRgb), Modifier.fillMaxWidth().height(40.dp))
                HapiTextField(
                    value = draft,
                    onValueChange = update,
                    enabled = true,
                    placeholder = "#RRGGBB",
                    label = "#RRGGBB",
                    tag = "theme-color-hex",
                    onDone = save,
                    onEscape = onDismiss,
                    maxLength = 32,
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                )
                "RGB".forEachIndexed { index, channel ->
                    val shift = (2 - index) * 8
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(channel.toString(), style = MaterialTheme.typography.bodyMedium)
                        Slider(
                            value = ((lastRgb shr shift) and 0xff).toFloat(),
                            valueRange = 0f..255f,
                            onValueChange = { value ->
                                val rgb = (lastRgb and (0xff shl shift).inv()) or (value.roundToInt() shl shift)
                                update(ThemeColor.fromRgb(rgb).hex)
                            },
                            modifier = Modifier.weight(1f).semantics { contentDescription = channel.toString() },
                        )
                    }
                }
            }
        },
        dismissButton = { HapiDialogDismissButton(stringResource(R.string.settings_cancel), onClick = onDismiss) },
        confirmButton = {
            HapiDialogConfirmButton(
                stringResource(R.string.settings_save),
                onClick = save,
                enabled = parsed != null,
                modifier = Modifier.testTag("theme-color-save"),
            )
        },
    )
}

@Composable
internal fun ThemeColorSwatch(value: ThemeColor, modifier: Modifier) {
    val shape = RoundedCornerShape(6.dp)
    Box(modifier.background(value.color, shape).border(1.dp, MaterialTheme.hapiTokens.border, shape))
}

private fun ThemeColorKey.labelRes(): Int = when (this) {
    ThemeColorKey.BACKGROUND -> R.string.settings_display_theme_colors_background
    ThemeColorKey.SURFACE -> R.string.settings_display_theme_colors_surface
    ThemeColorKey.TEXT -> R.string.settings_display_theme_colors_text
    ThemeColorKey.HINT -> R.string.settings_display_theme_colors_hint
    ThemeColorKey.ACCENT -> R.string.settings_display_theme_colors_accent
    ThemeColorKey.BORDER -> R.string.settings_display_theme_colors_border
    ThemeColorKey.USER_BUBBLE -> R.string.settings_display_theme_colors_user_bubble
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

/**
 * The web's session preview limit row: the label, and its number control at
 * the end (`SessionPreviewLimitControl`). The buttons disable at the bounds;
 * every change is clamped anyway so a racing stale value can never escape
 * the range.
 */
@Composable
private fun StepperRow(
    label: String,
    description: String,
    value: Int,
    onValueChange: (Int) -> Unit,
) {
    val decrease = stringResource(R.string.settings_display_preview_limit_decrease)
    val increase = stringResource(R.string.settings_display_preview_limit_increase)
    val field = stringResource(R.string.settings_display_preview_limit)
    SettingsRow(
        label = label,
        description = description,
        trailing = {
            SettingsStepper(
                value = value,
                onValueChange = onValueChange,
                min = SessionPreviewLimit.MIN,
                max = SessionPreviewLimit.MAX,
                decreaseLabel = decrease,
                increaseLabel = increase,
                fieldLabel = field,
            )
        },
    )
}

/**
 * One-of-N choice under its label, in the web's grid (`SettingsChoiceGroup`), with the group's own
 * sentence under the label when it has one (web `SettingsChoiceGroup`'s `description` prop).
 */
@Composable
private fun <T> ChoiceRow(
    label: String,
    options: List<ChoiceOption<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    columns: Int = 2,
    description: String? = null,
) {
    SettingsChoiceGroup(
        label = label,
        options = options.map { SettingsChoice(value = it.value, label = it.label) },
        selected = selected,
        onSelect = onSelect,
        columns = columns,
        description = description,
    )
}

private fun statusStackModeLabelRes(mode: StatusStackMode): Int = when (mode) {
    StatusStackMode.INLINE -> R.string.settings_display_status_stack_inline
    StatusStackMode.FLOAT -> R.string.settings_display_status_stack_float
}

private fun statusModeLabelRes(mode: SessionListStatusMode): Int = when (mode) {
    SessionListStatusMode.STANDARD -> R.string.settings_display_status_standard
    SessionListStatusMode.DETAILED -> R.string.settings_display_status_detailed
}

private fun pinInProgressModeLabelRes(mode: PinInProgressMode): Int = when (mode) {
    PinInProgressMode.OFF -> R.string.settings_display_pin_in_progress_off
    PinInProgressMode.JOBS -> R.string.settings_display_pin_in_progress_jobs
    PinInProgressMode.ALL -> R.string.settings_display_pin_in_progress_all
}
