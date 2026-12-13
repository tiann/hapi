package app.hapi.companion.feature.settings

import android.os.Build
import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.feature.pairing.CompanionPairingSection
import app.hapi.companion.push.PushBinding
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.theme.hapi
import kotlinx.coroutines.launch

/**
 * General settings: appearance, language, notifications, and settings for
 * the connected Hub. The dictation provider and language live on the Voice
 * page alone (one editor for those prefs); this page links there.
 */
@Composable
fun SettingsGeneralScreen(
    viewModel: SettingsViewModel,
    onOpenMachines: () -> Unit,
    onOpenVoice: () -> Unit,
    onBack: () -> Unit,
) {
    val theme by viewModel.themeSettings.collectAsState()
    val language by viewModel.language.collectAsState()
    val isOwner by viewModel.isOwner.collectAsState()
    val hubInfo by viewModel.hubInfo.collectAsState()
    val hubSettings by viewModel.hubSettings.collectAsState()
    val hubSettingsSaveError by viewModel.hubSettingsSaveError.collectAsState()
    val hubFeatures by viewModel.hubFeatures.collectAsState()
    val githubPrAwarenessPending by viewModel.githubPrAwarenessPending.collectAsState()
    val githubPrAwarenessError by viewModel.githubPrAwarenessError.collectAsState()
    val fallbackUrls by viewModel.fallbackUrls.collectAsState()
    val activeBaseUrl by viewModel.activeBaseUrl.collectAsState()
    val cursorRetry by viewModel.cursorRetry.collectAsState()

    // Web `PushNotificationsControl`: the local switch over every paired
    // hub's registration of this device, and what the OS lets it show.
    val graph = LocalAppGraph.current
    val context = LocalContext.current
    val notificationAccess = LocalBadgeNotificationAccess.current
    val pushEnabled by graph.pushNotificationPrefs.enabled.collectAsState(initial = true)
    val pushToggle = remember(graph) {
        PushNotificationsToggle(
            scope = graph.scope,
            prefs = graph.pushNotificationPrefs,
            pairedHubs = { graph.hubRegistry.state.value.hubs },
            registerHub = graph.deviceRegistrar::registerHubOnce,
            unregisterHub = graph.deviceRegistrar::unregisterHubOrThrow,
        )
    }
    val pushBusy by pushToggle.busy.collectAsState()
    val pushFailed by pushToggle.failed.collectAsState()
    val permission = rememberPushNotificationPermission()
    val pushSupported = remember { PushBinding.isAvailable(context) }
    // Re-read with the permission: the system Settings page is where channels change too.
    val channels = remember(permission.value) { pushChannelStates(context) }
    val pushScope = rememberCoroutineScope()
    // Persisted, not per composition: a denied request is a fact about this
    // device, so re-entering the page still points at the system settings.
    val permissionRequested by graph.pushNotificationPrefs.permissionRequested.collectAsState(initial = false)

    SettingsGeneralContent(
        theme = theme,
        language = language,
        hubUrl = viewModel.hubUrl,
        activeBaseUrl = activeBaseUrl,
        fallbackUrls = fallbackUrls,
        canEditFallbackUrls = viewModel.canEditFallbackUrls,
        onSaveFallbackUrls = viewModel::updateFallbackUrlsInput,
        hubInfo = hubInfo,
        isOwner = isOwner,
        hubSettings = hubSettings,
        hubSettingsSaveError = hubSettingsSaveError,
        onUpdateHubSettings = viewModel::updateHubSettings,
        hubFeatures = hubFeatures,
        githubPrAwarenessPending = githubPrAwarenessPending,
        githubPrAwarenessError = githubPrAwarenessError,
        onSetGithubPrAwareness = viewModel::setGithubPrAwareness,
        notifications = PushNotificationsUiState(
            supported = pushSupported,
            permission = permission.value,
            registered = pushEnabled,
            busy = pushBusy,
            failed = pushFailed,
            permissionRequested = permissionRequested,
            channels = channels,
        ),
        onSetPushNotifications = { enabled ->
            // The OS prompt goes out from the tap itself; a decline is read
            // as denied once the screen resumes (the permission stays ungranted).
            if (enabled && permission.value == PushNotificationPermission.NOT_GRANTED) {
                pushScope.launch { graph.pushNotificationPrefs.markPermissionRequested() }
                notificationAccess.requestPermission()
            }
            pushToggle.setEnabled(enabled)
        },
        onOpenNotificationSettings = { openAppNotificationSettings(context) },
        onOpenChannelSettings = { channelId -> openChannelNotificationSettings(context, channelId) },
        onOpenMachines = onOpenMachines,
        onOpenVoice = onOpenVoice,
        companionPairing = { CompanionPairingSection(hubUrl = activeBaseUrl) },
        onSetThemeMode = viewModel::setThemeMode,
        onSetDynamicColor = viewModel::setDynamicColor,
        onSetPreset = viewModel::setPreset,
        onSetLanguage = viewModel::setLanguage,
        onRetryHubInfo = viewModel::retryHubInfo,
        cursorRetry = cursorRetry,
        onSetCursorRetry = viewModel::setCursorRetry,
        onRefreshCursorRetry = viewModel::refreshCursorRetry,
        onBack = onBack,
    )
}

/**
 * The OS's notification standing for this app, re-read on every resume: the
 * permission prompt and the system Settings page both answer off-screen.
 */
@Composable
private fun rememberPushNotificationPermission(): State<PushNotificationPermission> {
    val context = LocalContext.current.applicationContext
    val lifecycleOwner = LocalLifecycleOwner.current
    val permission = remember { mutableStateOf(pushNotificationPermission(context)) }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) permission.value = pushNotificationPermission(context)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    return permission
}

/**
 * What the Cursor automatic-retry setting has to say when it could not be
 * read or written (web `routes/settings/chat.tsx`):
 *
 * - [None] — nothing failed.
 * - [Sync] — the write failed but the setting could still be read back: the
 *   hub refused to change it (some active session kept its old value), so the
 *   web says its own sentence — "Setting was left unchanged." — rather than
 *   the transport's words.
 * - [Detail] — the read failed: there is no setting, only the reason it could
 *   not be read, which is the hub's to phrase.
 */
internal enum class CursorRetryFailure { None, Sync, Detail }

/** [CursorRetryFailure] for the state the settings screen was handed. */
internal fun cursorRetryFailure(setting: CursorRetrySetting): CursorRetryFailure = when {
    setting.error.isNullOrBlank() -> CursorRetryFailure.None
    setting.enabled != null -> CursorRetryFailure.Sync
    else -> CursorRetryFailure.Detail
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
    isOwner: Boolean,
    hubSettings: HubSettingsState?,
    hubSettingsSaveError: String?,
    onUpdateHubSettings: (UpdateHubSettingsRequest) -> Unit,
    hubFeatures: HubFeaturesState? = null,
    githubPrAwarenessPending: Boolean = false,
    githubPrAwarenessError: String? = null,
    onSetGithubPrAwareness: (Boolean) -> Unit = {},
    notifications: PushNotificationsUiState = PushNotificationsUiState(),
    onSetPushNotifications: (Boolean) -> Unit = {},
    /** False where no Settings activity would open: the row then shows the manual path. */
    onOpenNotificationSettings: () -> Boolean = { false },
    onOpenChannelSettings: (String) -> Boolean = { false },
    onOpenMachines: () -> Unit = {},
    onOpenVoice: () -> Unit = {},
    /** The pairing card, supplied by the route (tests and previews leave it out). */
    companionPairing: (@Composable () -> Unit)? = null,
    onSetThemeMode: (ThemeMode) -> Unit,
    onSetDynamicColor: (Boolean) -> Unit,
    onSetPreset: (ColorThemePreset) -> Unit,
    onSetLanguage: (AppLanguage) -> Unit,
    onRetryHubInfo: () -> Unit,
    cursorRetry: CursorRetrySetting = CursorRetrySetting(),
    onSetCursorRetry: (Boolean) -> Unit = {},
    onRefreshCursorRetry: () -> Unit = {},
    onBack: () -> Unit,
) {
    var showFallbackUrlsDialog by rememberSaveable { mutableStateOf(false) }
    var showNotificationManualPath by rememberSaveable { mutableStateOf(false) }
    var showChannelsDialog by rememberSaveable { mutableStateOf(false) }
    var showChannelManualPath by rememberSaveable { mutableStateOf<String?>(null) }

    SettingsPage(
        title = stringResource(R.string.settings_category_general),
        onBack = onBack,
        description = stringResource(R.string.settings_category_general_summary),
    ) {
        SettingsSection(title = stringResource(R.string.settings_section_appearance)) {
            // web: the display mode is a four-column grid of the modes —
            // `grid-cols-2 sm:grid-cols-4`, two to a phone row — the chosen one
            // in the link color (no dialog).
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_theme),
                options = ThemeMode.entries.map { mode ->
                    SettingsChoice(value = mode, label = stringResource(themeModeLabelRes(mode)))
                },
                selected = theme.mode,
                onSelect = onSetThemeMode,
                columns = 4,
            )
            SettingsDivider()
            // web `ColorThemePicker`: every theme with its light/dark swatch, the
            // same `grid-cols-2 sm:grid-cols-4` as the modes above.
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_color_theme),
                options = ColorThemePreset.entries.map { preset ->
                    SettingsChoice(
                        value = preset,
                        label = stringResource(colorThemePresetLabelRes(preset)),
                        swatch = colorThemePresetSwatch(preset),
                    )
                },
                selected = theme.preset,
                onSelect = onSetPreset,
                columns = 4,
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Material You cannot run under the OLED scheme or a color
                // theme preset (both pin their own palettes), so the switch
                // reflects that and explains why it is off.
                val dynamicColorAvailable =
                    theme.mode != ThemeMode.OLED && theme.preset == ColorThemePreset.DEFAULT
                SettingsDivider()
                SettingsSwitchRow(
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

        // The Cursor automatic retry setting (web `routes/settings/chat.tsx`
        // "Model errors"): a switch with its description while the hub
        // reports the setting, otherwise a row that asks again. A write that
        // could not be applied says the web's own sentence — it is about the
        // setting, not the hub's transport — while a read that failed keeps
        // the hub's words, which are all there is to say about it.
        if (cursorRetry.enabled != null || cursorRetry.error != null) {
            SettingsSection(title = stringResource(R.string.settings_section_model_errors)) {
                if (cursorRetry.enabled != null) {
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_cursor_retry),
                        description = stringResource(R.string.settings_cursor_retry_desc),
                        checked = cursorRetry.enabled,
                        enabled = !cursorRetry.pending,
                        onCheckedChange = onSetCursorRetry,
                    )
                } else {
                    SettingsLinkRow(
                        label = stringResource(R.string.settings_cursor_retry),
                        value = stringResource(R.string.settings_retry),
                        onClick = onRefreshCursorRetry,
                    )
                }
                when (cursorRetryFailure(cursorRetry)) {
                    CursorRetryFailure.None -> Unit
                    CursorRetryFailure.Sync -> Text(
                        text = stringResource(R.string.settings_cursor_retry_sync_failed),
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.testTag("settings-cursor-retry-sync-failed"),
                    )
                    // The read failed: there is no setting to describe, only
                    // what the hub said about reading it.
                    CursorRetryFailure.Detail -> Text(
                        text = cursorRetry.error.orEmpty(),
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.testTag("settings-cursor-retry-detail"),
                    )
                }
            }
        }

        SettingsSection(title = stringResource(R.string.settings_section_language)) {
            // web: a two-column grid of the languages under the section's own
            // title, with no label of its own (`hideLabel`).
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_language),
                showLabel = false,
                options = AppLanguage.entries.map { choice ->
                    SettingsChoice(value = choice, label = languageLabel(choice))
                },
                selected = language,
                onSelect = onSetLanguage,
            )
        }

        // Web: Language, then Notifications (`PushNotificationsControl`) —
        // the push switch with its four-state line, the system settings
        // where the OS has the last word, and the five push channels.
        NotificationSettingsSection(
            notifications = notifications,
            onSetPushNotifications = onSetPushNotifications,
            onOpenNotificationSettings = onOpenNotificationSettings,
            showManualPath = showNotificationManualPath,
            onShowManualPathChange = { showNotificationManualPath = it },
            onOpenChannels = { showChannelsDialog = true },
        )

        // Web: the owner's GitHub PR awareness, from the hub's features — where the hub's environment pins it, the
        // switch stays as it is and says so.
        if (isOwner) {
            val awareness = (hubFeatures as? HubFeaturesState.Loaded)?.features?.githubPrAwareness
            val awarenessError = githubPrAwarenessError
            SettingsSection(title = stringResource(R.string.settings_github_pr_awareness)) {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_github_pr_awareness),
                    description = when {
                        awarenessError != null -> awarenessError
                        awareness?.source == "env" -> stringResource(R.string.settings_github_pr_awareness_env_pinned)
                        else -> stringResource(R.string.settings_github_pr_awareness_desc)
                    },
                    checked = awareness?.enabled == true,
                    enabled = awareness != null && awareness.source != "env" && !githubPrAwarenessPending,
                    onCheckedChange = onSetGithubPrAwareness,
                )
            }
        }

        if (isOwner && hubSettings is HubSettingsState.Loaded) {
            val settings = (hubSettings as HubSettingsState.Loaded).settings

            // Web: only where the hub has a translation provider; a hub that predates the setting omits it.
            if ((hubFeatures as? HubFeaturesState.Loaded)?.features?.inputTranslationAvailable == true) {
                settings.translateInputByDefault?.let { translate ->
                    SettingsSection(title = stringResource(R.string.settings_section_input_translation)) {
                        SettingsSwitchRow(
                            label = stringResource(R.string.settings_translate_input_by_default),
                            description = stringResource(R.string.settings_translate_input_by_default_desc),
                            checked = translate,
                            enabled = true,
                            onCheckedChange = { checked ->
                                onUpdateHubSettings(UpdateHubSettingsRequest(translateInputByDefault = checked))
                            },
                        )
                    }
                }
            }

            // Web twin: settings/general.tsx — sections render only when
            // the query has data; the fork's extra fields are absent on
            // upstream hubs (null ⇒ hide, matching upstream web).
            SettingsSection(title = stringResource(R.string.settings_section_summaries), description = stringResource(R.string.settings_summaries_description)) {
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_summary_contract),
                    description = stringResource(R.string.settings_summary_contract_desc),
                    checked = settings.sessionSummaryContract,
                    enabled = true,
                    onCheckedChange = { checked ->
                        onUpdateHubSettings(
                            UpdateHubSettingsRequest(sessionSummaryContract = checked),
                        )
                    },
                )
                SettingsDivider()
                SettingsSwitchRow(
                    label = stringResource(R.string.settings_summary_in_chat),
                    description = stringResource(R.string.settings_summary_in_chat_desc),
                    checked = settings.sessionSummaryInChat,
                    enabled = true,
                    onCheckedChange = { checked ->
                        onUpdateHubSettings(
                            UpdateHubSettingsRequest(sessionSummaryInChat = checked),
                        )
                    },
                )
            }

            settings.autoTitlePerTurn?.let { autoTitle ->
                SettingsSection(title = stringResource(R.string.settings_section_titles), description = stringResource(R.string.settings_titles_description)) {
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_auto_title_per_turn),
                        description = stringResource(R.string.settings_auto_title_per_turn_desc),
                        checked = autoTitle,
                        enabled = true,
                        onCheckedChange = { checked ->
                            onUpdateHubSettings(
                                UpdateHubSettingsRequest(autoTitlePerTurn = checked),
                            )
                        },
                    )
                }
            }

            settings.disablePeerTools?.let { disablePeerTools ->
                SettingsSection(
                    title = stringResource(R.string.settings_section_peer_tools),
                    description = stringResource(R.string.settings_peer_tools_description),
                ) {
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_disable_peer_tools),
                        description = stringResource(R.string.settings_disable_peer_tools_desc),
                        checked = disablePeerTools,
                        enabled = true,
                        onCheckedChange = { checked ->
                            onUpdateHubSettings(
                                UpdateHubSettingsRequest(disablePeerTools = checked),
                            )
                        },
                    )
                    // Web: only meaningful while the tools are off for everyone else; one field per request.
                    if (disablePeerTools) {
                        SettingsDivider()
                        SettingsSwitchRow(
                            label = stringResource(R.string.settings_peer_tools_bots_only),
                            description = stringResource(R.string.settings_peer_tools_bots_only_desc),
                            // A hub that predates the field omits it; that reads as off.
                            checked = settings.peerToolsBotsOnly == true,
                            enabled = true,
                            onCheckedChange = { checked ->
                                onUpdateHubSettings(UpdateHubSettingsRequest(peerToolsBotsOnly = checked))
                            },
                        )
                    }
                }
            }

            settings.telemetryLevel?.let { level ->
                // Web: an opt-in switch — on is level 1, off is 0; where the hub's environment pins the level, it says so.
                val pinned = settings.telemetryLevelSource == "env"
                SettingsSection(
                    title = stringResource(R.string.settings_section_developer_mode),
                    description = stringResource(R.string.settings_developer_mode_description),
                ) {
                    SettingsSwitchRow(
                        label = stringResource(R.string.settings_telemetry),
                        description = stringResource(if (pinned) R.string.settings_telemetry_env_pinned else R.string.settings_telemetry_desc),
                        checked = level > 0,
                        enabled = !pinned,
                        onCheckedChange = { checked ->
                            onUpdateHubSettings(UpdateHubSettingsRequest(telemetryLevel = if (checked) 1 else 0))
                        },
                    )
                }
            }

            // Web: the agents block — the hub's defaults for a new session and for a peer spawn.
            settings.peerSpawnDefaults?.let { defaults ->
                SpawnDefaultsSection(
                    defaults,
                    onChange = { next -> onUpdateHubSettings(UpdateHubSettingsRequest(peerSpawnDefaults = next)) },
                )
            }

            if (hubSettingsSaveError != null) {
                Text(
                    text = stringResource(R.string.settings_hub_save_failed, hubSettingsSaveError!!),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }

        // Voice input (assistant, dictation provider and language, keys) is
        // edited on the Voice page only — the row leads there.
        SettingsSection(title = null) {
            SettingsLinkRow(
                label = stringResource(R.string.settings_voice_title),
                description = stringResource(R.string.settings_voice_summary),
                onClick = onOpenVoice,
                modifier = Modifier.testTag("settings-voice-link"),
            )
        }

        SettingsSection(title = stringResource(R.string.settings_machines)) {
            SettingsLinkRow(
                label = stringResource(R.string.settings_machines),
                description = stringResource(R.string.settings_machines_summary),
                onClick = onOpenMachines,
            )
        }

        SettingsSection(title = stringResource(R.string.settings_hub)) {
            // The row is a link only while the hub is unreachable (tap to retry).
            val unreachable = hubInfo is HubInfoState.Failed
            SettingsRow(
                label = stringResource(R.string.settings_hub),
                value = hubUrl,
                description = when (val info = hubInfo) {
                    is HubInfoState.Loading -> stringResource(R.string.settings_hub_checking)
                    is HubInfoState.Loaded -> hubHealthLine(info.health)
                    is HubInfoState.Failed -> stringResource(R.string.settings_hub_unreachable)
                },
                onClick = if (unreachable) onRetryHubInfo else null,
                trailing = if (unreachable) {
                    { Icon(imageVector = HapiIcons.Chevron, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(16.dp)) }
                } else {
                    null
                },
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
                    trailing = {
                        Icon(
                            imageVector = HapiIcons.Chevron,
                            contentDescription = null,
                            tint = MaterialTheme.hapi.hint,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                )
            }
        }

        // Web: the pairing card is the page's last block (`general.tsx`, `settings.companion.title`).
        companionPairing?.invoke()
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

    if (showChannelsDialog) {
        NotificationChannelsDialog(
            channels = notifications.channels,
            onOpenChannel = { channel ->
                showChannelsDialog = false
                showChannelManualPath = channel.takeIf { !onOpenChannelSettings(it.id) }?.id
            },
            onOpenNotificationSettings = {
                showChannelsDialog = false
                showNotificationManualPath = !onOpenNotificationSettings()
            },
            onDismiss = { showChannelsDialog = false },
        )
    }

    showChannelManualPath?.let { channelId ->
        val name = PUSH_CHANNELS.firstOrNull { it.first == channelId }?.let { stringResource(it.second) } ?: channelId
        HapiAlertDialog(
            onDismissRequest = { showChannelManualPath = null },
            title = { Text(stringResource(R.string.settings_notifications_open_settings)) },
            text = {
                Text(
                    text = stringResource(R.string.settings_notification_entry_manual_path, name),
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                HapiDialogConfirmButton(stringResource(R.string.settings_cancel), onClick = { showChannelManualPath = null })
            },
        )
    }
}

// ---------------------------------------------------------------- dialogs --

/** Dialog to configure comma-separated fallback origins for multi-URL failover (OPT-20). */
@Composable
private fun FallbackUrlsDialog(
    initialValue: String,
    onSave: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var draft by rememberSaveable(initialValue) { mutableStateOf(initialValue) }
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_hub_fallback_urls)) },
        text = {
            Column {
                Text(
                    text = stringResource(R.string.settings_hub_fallback_urls_dialog_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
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
            HapiDialogConfirmButton(stringResource(R.string.settings_save), onClick = { onSave(draft) })
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.settings_cancel), onClick = onDismiss)
        },
    )
}

/**
 * Web `PushNotificationsControl` as a section: the switch over this device's
 * hub registration with the web's four-state line under it (unsupported,
 * denied, the last failure, else what it does), then — where the OS has the
 * last word — the system notification settings through the badge entry's
 * fallback chain (the manual path where nothing would open), and the entry
 * to the five push channels.
 */
@Composable
private fun NotificationSettingsSection(
    notifications: PushNotificationsUiState,
    onSetPushNotifications: (Boolean) -> Unit,
    onOpenNotificationSettings: () -> Boolean,
    showManualPath: Boolean,
    onShowManualPathChange: (Boolean) -> Unit,
    onOpenChannels: () -> Unit,
) {
    val toggle = notifications.toggle
    SettingsSection(title = stringResource(R.string.settings_section_notifications)) {
        SettingsSwitchRow(
            label = stringResource(R.string.settings_notifications_push),
            description = stringResource(pushNotificationNoticeRes(notifications.notice)),
            checked = toggle.checked,
            enabled = toggle.enabled,
            onCheckedChange = onSetPushNotifications,
            modifier = Modifier.testTag("settings-push-notifications"),
        )
        if (notifications.supported && notifications.permission != PushNotificationPermission.GRANTED) {
            SettingsDivider()
            SettingsLinkRow(
                label = stringResource(R.string.settings_notifications_open_settings),
                onClick = { onShowManualPathChange(!onOpenNotificationSettings()) },
                modifier = Modifier.testTag("settings-notification-settings-entry"),
            )
            if (showManualPath) {
                Text(
                    text = stringResource(R.string.settings_notifications_manual_path),
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                        .testTag("settings-notification-settings-manual-path"),
                )
            }
        }
        if (notifications.supported) {
            SettingsDivider()
            val blocked = notifications.channels.count { it.blocked }
            SettingsLinkRow(
                label = stringResource(R.string.settings_notifications_channels),
                value = if (blocked > 0) stringResource(R.string.settings_notifications_channels_blocked, blocked) else null,
                onClick = onOpenChannels,
                modifier = Modifier.testTag("settings-notification-channels-entry"),
            )
        }
    }
}

/** The five push channels with what each is for; a row opens that channel's system page. */
@Composable
private fun NotificationChannelsDialog(
    channels: List<PushChannelState>,
    onDismiss: () -> Unit,
    onOpenChannel: (PushChannelState) -> Unit,
    onOpenNotificationSettings: () -> Unit,
) {
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_notifications_channels)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                channels.forEachIndexed { index, channel ->
                    if (index > 0) SettingsDivider()
                    SettingsRow(
                        label = stringResource(channel.nameRes),
                        description = stringResource(channel.descriptionRes),
                        value = if (channel.blocked) stringResource(R.string.settings_notifications_channel_blocked) else null,
                        onClick = { onOpenChannel(channel) },
                        modifier = Modifier.testTag("settings-notification-channel-${channel.id}"),
                    )
                }
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(stringResource(R.string.settings_notifications_open_settings), onClick = onOpenNotificationSettings)
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.settings_cancel), onClick = onDismiss)
        },
    )
}

/** The web's four lines, as resources. */
internal fun pushNotificationNoticeRes(notice: PushNotificationNotice): Int = when (notice) {
    PushNotificationNotice.UNSUPPORTED -> R.string.settings_notifications_unsupported
    PushNotificationNotice.DENIED -> R.string.settings_notifications_denied
    PushNotificationNotice.FAILED -> R.string.settings_notifications_failed
    PushNotificationNotice.DESCRIPTION -> R.string.settings_notifications_description
}

internal fun themeModeLabelRes(mode: ThemeMode): Int = when (mode) {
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
internal fun languageLabel(language: AppLanguage): String = when (language) {
    AppLanguage.SYSTEM -> stringResource(R.string.settings_language_system)
    AppLanguage.ENGLISH -> "English"
    AppLanguage.SIMPLIFIED_CHINESE -> "简体中文"
    AppLanguage.RUSSIAN -> "Русский"
    AppLanguage.JAPANESE -> "日本語"
}

/** One of the app's languages for a BCP-47 tag, by its primary subtag; English otherwise (the web's fallback). */
internal fun appLanguageForLocaleTag(tag: String): AppLanguage = when (tag.trim().lowercase().substringBefore('-')) {
    "zh" -> AppLanguage.SIMPLIFIED_CHINESE
    "ru" -> AppLanguage.RUSSIAN
    "ja" -> AppLanguage.JAPANESE
    else -> AppLanguage.ENGLISH
}

/**
 * The language the app is showing while it follows the device (web
 * `locale`): the per-app locale list when one is applied, else the device's
 * first locale, mapped onto the app's four languages.
 */
internal fun systemAppLanguage(): AppLanguage {
    val applied = AppCompatDelegate.getApplicationLocales()
    val locales = if (applied.isEmpty) LocaleListCompat.getAdjustedDefault() else applied
    return appLanguageForLocaleTag(locales.toLanguageTags().substringBefore(','))
}

/**
 * The hub row's line: what `/health` says it is, and — P6s — the build it names
 * when it names one. A hub from before the field, or one installed without a
 * build tag, says nothing of it rather than being given this app's version, which
 * is a different program's number (2026-12-11 audit, D8).
 */
@Composable
internal fun hubHealthLine(health: app.hapi.protocol.wire.HubHealthResponse): String =
    health.buildName?.let { build ->
        stringResource(R.string.settings_hub_health_build, health.status, health.protocolVersion, build)
    } ?: stringResource(R.string.settings_hub_health, health.status, health.protocolVersion)
