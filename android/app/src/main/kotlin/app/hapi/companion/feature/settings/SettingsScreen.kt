package app.hapi.companion.feature.settings

import android.os.Build
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.os.LocaleListCompat
import app.hapi.companion.BuildConfig
import app.hapi.companion.R
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.protocol.wire.SUPPORTED_PROTOCOL_VERSION
import app.hapi.protocol.wire.TranscriptionProviderInfo

/**
 * General subpage of the settings hub (P2 IA): the catch-all category for
 * everything without a dedicated category on this branch — Appearance (theme
 * mode + color theme + Material You), the owner-only Cursor auto-retry,
 * follow-up default, and session-summary switches (web Settings → General),
 * Language, Dictation (provider + language when the hub offers standard
 * transcription), and About (app/protocol versions + hub health). Machines is
 * its own hub category (see [SettingsHubCatalog]); the former owner-only
 * Usage/Storage rows moved hub-level, their owner gate unchanged.
 */
@Composable
fun SettingsGeneralScreen(
    viewModel: SettingsViewModel,
    dictation: DictationSettingsViewModel,
    onBack: () -> Unit,
) {
    val theme by viewModel.themeSettings.collectAsState()
    val language by viewModel.language.collectAsState()
    val hubInfo by viewModel.hubInfo.collectAsState()
    val cursorRetry by viewModel.cursorRetry.collectAsState()
    val followUpDefault by viewModel.followUpDefault.collectAsState()
    val sessionSummaries by viewModel.sessionSummaries.collectAsState()
    val fallbackUrls by viewModel.fallbackUrls.collectAsState()
    val activeBaseUrl by viewModel.activeBaseUrl.collectAsState()
    val dictationState by dictation.state.collectAsState()

    LaunchedEffect(dictation) { dictation.start() }

    SettingsGeneralContent(
        theme = theme,
        language = language,
        hubUrl = viewModel.hubUrl,
        activeBaseUrl = activeBaseUrl,
        fallbackUrls = fallbackUrls,
        canEditFallbackUrls = viewModel.canEditFallbackUrls,
        onSaveFallbackUrls = viewModel::updateFallbackUrlsInput,
        hubInfo = hubInfo,
        onSetThemeMode = viewModel::setThemeMode,
        onSetDynamicColor = viewModel::setDynamicColor,
        onSetPreset = viewModel::setPreset,
        onSetLanguage = viewModel::setLanguage,
        onRetryHubInfo = viewModel::retryHubInfo,
        cursorRetry = cursorRetry,
        onSetCursorRetry = viewModel::setCursorRetry,
        onRefreshCursorRetry = viewModel::refreshCursorRetry,
        followUpDefault = followUpDefault,
        onSetFollowUpDefault = viewModel::setFollowUpDefault,
        sessionSummaries = sessionSummaries,
        onRefreshSessionSummaries = viewModel::refreshSessionSummaries,
        onSetSessionSummary = viewModel::setSessionSummary,
        dictationState = dictationState,
        onSetDictationProvider = dictation::setProvider,
        onSetDictationLanguage = dictation::setLanguage,
        onBack = onBack,
    )
}

/** State-injected body of [SettingsGeneralScreen] — previewable without a VM. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsGeneralContent(
    theme: ThemeSettings,
    language: AppLanguage,
    hubUrl: String,
    activeBaseUrl: String = hubUrl,
    fallbackUrls: List<String> = emptyList(),
    canEditFallbackUrls: Boolean = false,
    onSaveFallbackUrls: (String) -> Unit = {},
    hubInfo: HubInfoState,
    onSetThemeMode: (ThemeMode) -> Unit,
    onSetDynamicColor: (Boolean) -> Unit,
    onSetPreset: (ColorThemePreset) -> Unit,
    onSetLanguage: (AppLanguage) -> Unit,
    onRetryHubInfo: () -> Unit,
    cursorRetry: CursorRetrySetting = CursorRetrySetting(),
    onSetCursorRetry: (Boolean) -> Unit = {},
    onRefreshCursorRetry: () -> Unit = {},
    followUpDefault: FollowUpDefaultSetting = FollowUpDefaultSetting(),
    onSetFollowUpDefault: (String) -> Unit = {},
    sessionSummaries: SessionSummaryState = SessionSummaryState(),
    onRefreshSessionSummaries: () -> Unit = {},
    onSetSessionSummary: (SessionSummaryField, Boolean) -> Unit = { _, _ -> },
    dictationState: DictationSettingsUiState = DictationSettingsUiState(),
    onSetDictationProvider: (String) -> Unit = {},
    onSetDictationLanguage: (String?) -> Unit = {},
    onBack: () -> Unit,
) {
    var showFollowUpDialog by rememberSaveable { mutableStateOf(false) }
    val followUpLabels = mapOf(
        "steer" to stringResource(R.string.settings_follow_up_steer),
        "queue" to stringResource(R.string.settings_follow_up_queue),
    )
    var showThemeDialog by rememberSaveable { mutableStateOf(false) }
    var showColorThemeDialog by rememberSaveable { mutableStateOf(false) }
    var showLanguageDialog by rememberSaveable { mutableStateOf(false) }
    var showFallbackUrlsDialog by rememberSaveable { mutableStateOf(false) }
    var showDictationProviderDialog by rememberSaveable { mutableStateOf(false) }
    var showDictationLanguageDialog by rememberSaveable { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(stringResource(R.string.settings_category_general)) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            Icons.AutoMirrored.Filled.ArrowBack,
                            contentDescription = stringResource(R.string.settings_back),
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            SettingsSection(title = stringResource(R.string.settings_section_appearance)) {
                SettingsRow(
                    label = stringResource(R.string.settings_theme),
                    value = stringResource(themeModeLabelRes(theme.mode)),
                    onClick = { showThemeDialog = true },
                )
                SettingsDivider()
                SettingsRow(
                    label = stringResource(R.string.settings_color_theme),
                    value = stringResource(colorThemePresetLabelRes(theme.preset)),
                    onClick = { showColorThemeDialog = true },
                )
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    // Material You cannot run under the OLED scheme or a color
                    // theme preset (both pin their own palettes), so the switch
                    // reflects that and explains why it is off.
                    val dynamicColorAvailable =
                        theme.mode != ThemeMode.OLED && theme.preset == ColorThemePreset.DEFAULT
                    SettingsDivider()
                    SwitchRow(
                        label = stringResource(R.string.settings_dynamic_color),
                        description = stringResource(
                            when {
                                theme.mode == ThemeMode.OLED -> R.string.settings_dynamic_color_oled_note
                                theme.preset != ColorThemePreset.DEFAULT ->
                                    R.string.settings_dynamic_color_preset_note
                                else -> R.string.settings_dynamic_color_description
                            }
                        ),
                        checked = theme.dynamicColor && dynamicColorAvailable,
                        enabled = dynamicColorAvailable,
                        onCheckedChange = onSetDynamicColor,
                    )
                }
            }

            if (cursorRetry.enabled != null || cursorRetry.error != null) {
                SettingsSection(title = "Cursor") {
                    if (cursorRetry.enabled != null) {
                        SwitchRow(
                            label = stringResource(R.string.settings_cursor_retry),
                            checked = cursorRetry.enabled,
                            enabled = !cursorRetry.pending,
                            onCheckedChange = onSetCursorRetry,
                        )
                    } else {
                        SettingsRow(
                            label = stringResource(R.string.settings_cursor_retry),
                            value = stringResource(R.string.settings_retry),
                            onClick = onRefreshCursorRetry,
                        )
                    }
                    cursorRetry.error?.takeIf { it.isNotBlank() }?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            }
            if (followUpDefault.value != null) {
                SettingsSection(title = stringResource(R.string.settings_section_chat)) {
                    SettingsRow(
                        label = stringResource(R.string.settings_follow_up_default),
                        value = followUpLabels[followUpDefault.value] ?: followUpDefault.value,
                        description = stringResource(R.string.settings_follow_up_default_description),
                        onClick = if (followUpDefault.pending) null else ({ showFollowUpDialog = true }),
                    )
                    followUpDefault.error?.takeIf { it.isNotBlank() }?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            }

            // Web Settings → General "Session status summaries" (owner-only).
            // Only the emit switch lives here: "Show status summaries in chat"
            // has no Android counterpart yet (the transcript never reads it),
            // so the switch is left out rather than shipped inert.
            if (sessionSummaries.known || sessionSummaries.error != null) {
                SettingsSection(title = stringResource(R.string.settings_section_summaries)) {
                    val contract = sessionSummaries.contract
                    if (contract != null) {
                        SwitchRow(
                            label = stringResource(R.string.settings_summary_contract),
                            description = stringResource(R.string.settings_summary_contract_desc),
                            checked = contract,
                            enabled = !sessionSummaries.pending,
                            onCheckedChange = { onSetSessionSummary(SessionSummaryField.CONTRACT, it) },
                        )
                    } else {
                        SettingsRow(
                            label = stringResource(R.string.settings_summary_contract),
                            value = stringResource(R.string.settings_retry),
                            onClick = onRefreshSessionSummaries,
                        )
                    }
                    sessionSummaries.error?.takeIf { it.isNotBlank() }?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            }
            SettingsSection(title = stringResource(R.string.settings_section_language)) {
                SettingsRow(
                    label = stringResource(R.string.settings_language),
                    value = languageLabel(language),
                    onClick = { showLanguageDialog = true },
                )
            }

            // Hidden until the hub confirms a standard-capable provider — the
            // chat mic button follows the same availability rule.
            if (dictationState.loaded && dictationState.providers.isNotEmpty()) {
                SettingsSection(title = stringResource(R.string.settings_section_dictation)) {
                    SettingsRow(
                        label = stringResource(R.string.settings_dictation_provider),
                        value = dictationState.providers
                            .firstOrNull { it.id == dictationState.resolvedProviderId }
                            ?.label,
                        onClick = { showDictationProviderDialog = true },
                    )
                    SettingsDivider()
                    SettingsRow(
                        label = stringResource(R.string.settings_dictation_language),
                        value = dictationLanguageValue(dictationState.language),
                        onClick = { showDictationLanguageDialog = true },
                    )
                }
            }

            SettingsSection(title = stringResource(R.string.settings_section_about)) {
                SettingsRow(
                    label = stringResource(R.string.settings_app_version),
                    value = BuildConfig.VERSION_NAME,
                )
                SettingsDivider()
                SettingsRow(
                    label = stringResource(R.string.settings_protocol_version),
                    value = SUPPORTED_PROTOCOL_VERSION.toString(),
                )
                SettingsDivider()
                SettingsRow(
                    label = stringResource(R.string.settings_hub),
                    value = hubUrl,
                    description = when (val info = hubInfo) {
                        is HubInfoState.Loading -> stringResource(R.string.settings_hub_checking)
                        is HubInfoState.Loaded -> stringResource(
                            R.string.settings_hub_health,
                            info.health.status,
                            info.health.protocolVersion,
                        )
                        is HubInfoState.Failed -> stringResource(R.string.settings_hub_unreachable)
                    },
                    onClick = if (hubInfo is HubInfoState.Failed) onRetryHubInfo else null,
                )
                if (canEditFallbackUrls) {
                    SettingsDivider()
                    val activeNote = if (activeBaseUrl != hubUrl) {
                        stringResource(R.string.settings_hub_fallback_active_note, activeBaseUrl)
                    } else {
                        stringResource(R.string.settings_hub_fallback_urls_description)
                    }
                    SettingsRow(
                        label = stringResource(R.string.settings_hub_fallback_urls),
                        value = if (fallbackUrls.isEmpty()) {
                            stringResource(R.string.settings_hub_fallback_urls_none)
                        } else {
                            fallbackUrls.joinToString(", ")
                        },
                        description = activeNote,
                        onClick = { showFallbackUrlsDialog = true },
                    )
                }
                SettingsDivider()
                app.hapi.companion.ui.components.PrivacyPolicyLink()
            }
        }
    }

    if (showFallbackUrlsDialog) {
        FallbackUrlsDialog(
            initialValue = fallbackUrls.joinToString(", "),
            onSave = { input ->
                showFallbackUrlsDialog = false
                onSaveFallbackUrls(input)
            },
            onDismiss = { showFallbackUrlsDialog = false },
        )
    }

    if (showThemeDialog) {
        ThemeModeDialog(
            selected = theme.mode,
            onSelect = { mode ->
                showThemeDialog = false
                onSetThemeMode(mode)
            },
            onDismiss = { showThemeDialog = false },
        )
    }

    if (showColorThemeDialog) {
        ColorThemeDialog(
            selected = theme.preset,
            onSelect = { preset ->
                showColorThemeDialog = false
                onSetPreset(preset)
            },
            onDismiss = { showColorThemeDialog = false },
        )
    }

    if (showFollowUpDialog) {
        ChoiceDialog(
            title = stringResource(R.string.settings_follow_up_default),
            options = followUpLabels.map { (value, label) -> ChoiceOption<String?>(value = value, label = label) },
            selected = followUpDefault.value,
            onSelect = { value ->
                showFollowUpDialog = false
                if (value != null) onSetFollowUpDefault(value)
            },
            onDismiss = { showFollowUpDialog = false },
            dismissLabel = stringResource(R.string.settings_cancel),
        )
    }

    if (showLanguageDialog) {
        LanguageDialog(
            selected = language,
            onSelect = { choice ->
                showLanguageDialog = false
                onSetLanguage(choice)
                // Apply immediately (B-M5a): appcompat recreates the activity
                // with the new locale and, thanks to autoStoreLocales in the
                // manifest, re-applies it on every cold start. The DataStore
                // write above keeps the settings row in sync.
                AppCompatDelegate.setApplicationLocales(
                    LocaleListCompat.forLanguageTags(choice.localeTags),
                )
            },
            onDismiss = { showLanguageDialog = false },
        )
    }

    if (showDictationProviderDialog) {
        DictationProviderDialog(
            providers = dictationState.providers,
            selectedId = dictationState.resolvedProviderId,
            onSelect = { providerId ->
                showDictationProviderDialog = false
                onSetDictationProvider(providerId)
            },
            onDismiss = { showDictationProviderDialog = false },
        )
    }

    if (showDictationLanguageDialog) {
        DictationLanguageDialog(
            selectedCode = dictationState.language,
            onSelect = { code ->
                showDictationLanguageDialog = false
                onSetDictationLanguage(code)
            },
            onDismiss = { showDictationLanguageDialog = false },
        )
    }
}

// ------------------------------------------------------------- primitives --

@Composable
private fun SettingsSection(title: String, content: @Composable () -> Unit) {
    Column {
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
            modifier = Modifier.padding(start = 4.dp, bottom = 6.dp),
        )
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column { content() }
        }
    }
}

@Composable
private fun SettingsDivider() {
    HorizontalDivider(
        color = MaterialTheme.colorScheme.outlineVariant,
        modifier = Modifier.padding(horizontal = 16.dp),
    )
}

@Composable
private fun SettingsRow(
    label: String,
    value: String? = null,
    description: String? = null,
    onClick: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .let { if (onClick != null) it.clickable(onClick = onClick) else it }
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(text = label, style = MaterialTheme.typography.bodyLarge)
            if (description != null) {
                Text(
                    text = description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        if (value != null) {
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 12.dp),
            )
        }
    }
}

@Composable
private fun SwitchRow(
    label: String,
    description: String? = null,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(text = label, style = MaterialTheme.typography.bodyLarge)
            if (description != null) Text(
                text = description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
        Spacer(modifier = Modifier.padding(start = 12.dp))
        Switch(checked = checked, onCheckedChange = onCheckedChange, enabled = enabled)
    }
}

// ---------------------------------------------------------------- dialogs --

/** Dialog to configure comma-separated fallback origins for multi-URL failover. */
@Composable
private fun FallbackUrlsDialog(
    initialValue: String,
    onSave: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var draft by rememberSaveable(initialValue) { mutableStateOf(initialValue) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_hub_fallback_urls)) },
        text = {
            Column {
                Text(
                    text = stringResource(R.string.settings_hub_fallback_urls_dialog_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    placeholder = { Text(stringResource(R.string.settings_hub_fallback_urls_placeholder)) },
                    singleLine = false,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            TextButton(onClick = { onSave(draft) }) {
                Text(stringResource(R.string.settings_save))
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.settings_cancel))
            }
        },
    )
}

/** Expressive theme picker: choice cards with fixed light/dark preview swatches. */
@Composable
private fun ThemeModeDialog(
    selected: ThemeMode,
    onSelect: (ThemeMode) -> Unit,
    onDismiss: () -> Unit,
) {
    ChoiceDialog(
        title = stringResource(R.string.settings_theme),
        options = ThemeMode.entries.map { mode ->
            ChoiceOption(
                value = mode,
                label = stringResource(themeModeLabelRes(mode)),
                swatch = themeModeSwatch(mode),
            )
        },
        selected = selected,
        onSelect = onSelect,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.settings_cancel),
    )
}

/** Expressive language picker: choice cards; names render in their own language. */
@Composable
private fun LanguageDialog(
    selected: AppLanguage,
    onSelect: (AppLanguage) -> Unit,
    onDismiss: () -> Unit,
) {
    ChoiceDialog(
        title = stringResource(R.string.settings_language),
        options = AppLanguage.entries.map { language ->
            ChoiceOption(
                value = language,
                label = languageLabel(language),
            )
        },
        selected = selected,
        onSelect = onSelect,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.settings_cancel),
    )
}

/**
 * Expressive color-theme picker: each card carries the preset's light/dark
 * canvas split plus its accent strip, so the options are recognizable at a
 * glance. Proper nouns stay untranslated on every locale (web parity); only
 * the default entry localizes.
 */
@Composable
private fun ColorThemeDialog(
    selected: ColorThemePreset,
    onSelect: (ColorThemePreset) -> Unit,
    onDismiss: () -> Unit,
) {
    ChoiceDialog(
        title = stringResource(R.string.settings_color_theme),
        options = ColorThemePreset.entries.map { preset ->
            ChoiceOption(
                value = preset,
                label = stringResource(colorThemePresetLabelRes(preset)),
                swatch = colorThemePresetSwatch(preset),
            )
        },
        selected = selected,
        onSelect = onSelect,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.settings_cancel),
    )
}


/** Transcription provider picker — the hub's standard-capable entries only. */
@Composable
private fun DictationProviderDialog(
    providers: List<TranscriptionProviderInfo>,
    selectedId: String?,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    ChoiceDialog(
        title = stringResource(R.string.settings_dictation_provider),
        options = providers.map { provider ->
            ChoiceOption(
                value = provider.id,
                label = provider.label,
            )
        },
        selected = selectedId.orEmpty(),
        onSelect = onSelect,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.settings_cancel),
    )
}

/** Dictation language picker: localized Auto-detect row + native-name rows. */
@Composable
internal fun DictationLanguageDialog(
    selectedCode: String?,
    onSelect: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    ChoiceDialog(
        title = stringResource(R.string.settings_dictation_language),
        options = buildList {
            add(
                ChoiceOption(
                    value = null,
                    label = stringResource(R.string.settings_dictation_language_auto),
                ),
            )
            DICTATION_LANGUAGES.forEach { language ->
                add(
                    ChoiceOption(
                        value = language.code,
                        label = language.label,
                    ),
                )
            }
        },
        selected = selectedCode,
        onSelect = onSelect,
        onDismiss = onDismiss,
        dismissLabel = stringResource(R.string.settings_cancel),
    )
}

/** Language row value: catalog label, or Auto-detect for null. */
@Composable
private fun dictationLanguageValue(code: String?): String =
    findDictationLanguage(code)?.label ?: stringResource(R.string.settings_dictation_language_auto)

private fun themeModeLabelRes(mode: ThemeMode): Int = when (mode) {
    ThemeMode.SYSTEM -> R.string.settings_theme_system
    ThemeMode.LIGHT -> R.string.settings_theme_light
    ThemeMode.DARK -> R.string.settings_theme_dark
    ThemeMode.OLED -> R.string.settings_theme_oled
}

private fun colorThemePresetLabelRes(preset: ColorThemePreset): Int = when (preset) {
    ColorThemePreset.DEFAULT -> R.string.settings_color_theme_default
    ColorThemePreset.NOTION -> R.string.settings_color_theme_notion
    ColorThemePreset.ONE -> R.string.settings_color_theme_one
    ColorThemePreset.PROOF -> R.string.settings_color_theme_proof
    ColorThemePreset.RAYCAST -> R.string.settings_color_theme_raycast
    ColorThemePreset.ROSE_PINE -> R.string.settings_color_theme_rose_pine
    ColorThemePreset.SOLARIZED -> R.string.settings_color_theme_solarized
    ColorThemePreset.VERCEL -> R.string.settings_color_theme_vercel
    ColorThemePreset.VS_CODE_PLUS -> R.string.settings_color_theme_vs_code_plus
    ColorThemePreset.XCODE -> R.string.settings_color_theme_xcode
    ColorThemePreset.LINEAR -> R.string.settings_color_theme_linear
    ColorThemePreset.LOBSTER -> R.string.settings_color_theme_lobster
    ColorThemePreset.MATERIAL -> R.string.settings_color_theme_material
    ColorThemePreset.MATRIX -> R.string.settings_color_theme_matrix
    ColorThemePreset.MONOKAI -> R.string.settings_color_theme_monokai
    ColorThemePreset.NIGHT_OWL -> R.string.settings_color_theme_night_owl
    ColorThemePreset.NORD -> R.string.settings_color_theme_nord
}

/**
 * Language names are shown in their own language (standard picker
 * convention), so they are string literals, not resources; only the
 * follow-system row translates with the app language.
 */
@Composable
private fun languageLabel(language: AppLanguage): String = when (language) {
    AppLanguage.SYSTEM -> stringResource(R.string.settings_language_system)
    AppLanguage.ENGLISH -> "English"
    AppLanguage.SIMPLIFIED_CHINESE -> "简体中文"
    AppLanguage.RUSSIAN -> "Русский"
    AppLanguage.JAPANESE -> "日本語"
}
