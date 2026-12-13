package app.hapi.companion.feature.settings

import android.media.AudioAttributes
import android.media.MediaPlayer
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.feature.chat.composer.PRODUCTION_REALTIME_PROVIDERS
import app.hapi.companion.feature.chat.composer.availableDictationProviders
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.VoiceCatalogs
import app.hapi.protocol.wire.VoiceInfo
import app.hapi.protocol.wire.providerCredential
import app.hapi.protocol.voice.DEFAULT_VOICE_CHARACTER
import app.hapi.protocol.voice.DEFAULT_VOICE_IDENTITY
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH

class AndroidVoicePreviewPlayer : VoicePreviewPlayer {
    private var player: MediaPlayer? = null

    override fun play(url: String, onEnded: () -> Unit) {
        stop()
        runCatching {
            val mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .build(),
                )
                setDataSource(url)
                setOnPreparedListener { it.start() }
                setOnCompletionListener {
                    stop()
                    onEnded()
                }
                setOnErrorListener { _, _, _ ->
                    stop()
                    onEnded()
                    true
                }
                prepareAsync()
            }
            player = mp
        }.onFailure {
            stop()
            onEnded()
        }
    }

    override fun stop() {
        player?.runCatching {
            if (isPlaying) stop()
            release()
        }
        player = null
    }
}

@Composable
fun SettingsVoiceScreen(
    viewModel: VoiceSettingsViewModel,
    onOpenVoices: () -> Unit,
    onOpenAdvanced: () -> Unit,
    onBack: () -> Unit,
) {
    val state by viewModel.state.collectAsState()
    LaunchedEffect(viewModel) { viewModel.start() }

    SettingsVoiceContent(
        state = state,
        onSetVoiceMode = viewModel::setVoiceMode,
        onSetBackend = viewModel::setBackend,
        onSetDictationProvider = viewModel::setDictationProvider,
        onSetTranscriptionMode = viewModel::setTranscriptionMode,
        onSetLanguage = viewModel::setLanguage,
        onSetProactiveOpening = viewModel::setProactiveOpening,
        onSetResponseLength = viewModel::setResponseLength,
        onSaveCredential = viewModel::saveCredential,
        onClearCredential = viewModel::clearCredential,
        onSaveOpenAiCompatible = viewModel::saveOpenAiCompatible,
        onSaveMaxDuration = viewModel::saveElevenLabsMaxDuration,
        onResetMaxDuration = viewModel::resetElevenLabsMaxDuration,
        onOpenVoices = onOpenVoices,
        onOpenAdvanced = onOpenAdvanced,
        onBack = onBack,
    )
}

@Composable
internal fun SettingsVoiceContent(
    state: VoiceSettingsUiState,
    onSetVoiceMode: (VoiceInputMode) -> Unit,
    onSetBackend: (String) -> Unit,
    onSetDictationProvider: (String?) -> Unit,
    onSetTranscriptionMode: (String) -> Unit,
    onSetLanguage: (String?) -> Unit,
    onSetProactiveOpening: (Boolean) -> Unit,
    onSetResponseLength: (VoiceResponseLength) -> Unit,
    onSaveCredential: (String, String) -> Unit,
    onClearCredential: (String) -> Unit,
    onSaveOpenAiCompatible: (String, String, String) -> Unit,
    onSaveMaxDuration: (Int) -> Unit,
    onOpenVoices: () -> Unit,
    onOpenAdvanced: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    onResetMaxDuration: () -> Unit = {},
) {
    var showCredentials by remember { mutableStateOf(false) }
    var languagePickerOpen by remember { mutableStateOf(false) }
    val s = state.settings
    val nativeProviders = remember(state.providers) { nativeDictationProviders(state.providers) }
    // Providers the hub offers in realtime that this build cannot run: their settings say "Standard only".
    val realtimeDowngraded = remember(state.providers) { realtimeDowngradedProviders(state.providers) }
    val selectedVoiceName = state.voices
        .firstOrNull { it.id == s.voiceIdFor(state.effectiveBackend) }
        ?.name ?: stringResource(R.string.settings_voice_voice_default)
    val languageLabel = findDictationLanguage(state.language)?.label
        ?: stringResource(R.string.settings_dictation_language_auto)
    val needsAssistantOnboard = s.voiceMode == VoiceInputMode.ASSISTANT &&
        state.backendsLoaded && state.configuredBackends.isEmpty()
    val needsDictationOnboard = s.voiceMode == VoiceInputMode.DICTATION &&
        state.providersLoaded && nativeProviders.isEmpty()
    val credentialsOpen = state.isOwner && (showCredentials || needsAssistantOnboard || needsDictationOnboard)

    SettingsPage(
        title = stringResource(R.string.settings_voice_title),
        onBack = onBack,
        description = stringResource(R.string.settings_voice_description),
        modifier = modifier,
    ) {
        SettingsSection(
            title = stringResource(R.string.settings_voice_input_mode),
            description = stringResource(R.string.settings_voice_input_mode_hint),
        ) {
            SettingsChoiceGroup(
                label = stringResource(R.string.settings_voice_input_mode),
                showLabel = false,
                options = listOf(
                    SettingsChoice(
                        value = VoiceInputMode.ASSISTANT,
                        label = stringResource(R.string.settings_voice_mode_assistant),
                        description = stringResource(R.string.settings_voice_mode_assistant_hint),
                    ),
                    SettingsChoice(
                        value = VoiceInputMode.DICTATION,
                        label = stringResource(R.string.settings_voice_mode_dictation),
                        description = stringResource(R.string.settings_voice_mode_dictation_hint),
                    ),
                ),
                selected = s.voiceMode,
                onSelect = {
                    onSetVoiceMode(it)
                    showCredentials = false
                },
            )
        }

        SettingsSection(
            title = stringResource(R.string.settings_voice_connection),
            description = stringResource(R.string.settings_voice_group_hint),
        ) {
            if (s.voiceMode == VoiceInputMode.ASSISTANT) {
                if (state.configuredBackends.size > 1 && state.effectiveBackend != null) {
                    SettingsChoiceGroup(
                        label = stringResource(R.string.settings_voice_backend),
                        options = state.configuredBackends.map { id ->
                            SettingsChoice(value = id, label = VoiceCatalogs.backendLabel(id))
                        },
                        selected = state.effectiveBackend,
                        onSelect = onSetBackend,
                    )
                    SettingsDivider()
                } else if (state.backendsLoaded && state.configuredBackends.isEmpty()) {
                    Text(
                        text = stringResource(R.string.settings_voice_no_backend),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(14.dp),
                    )
                    SettingsDivider()
                }
                // ElevenLabs ConvAI is not wired natively (a WebRTC dependency decision is
                // outstanding), so picking it as the assistant backend is stated, not implied.
                if (state.effectiveBackend == "elevenlabs") {
                    Text(
                        text = stringResource(R.string.settings_voice_elevenlabs_convai_unavailable),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
                            .testTag("voice-elevenlabs-unavailable"),
                    )
                    SettingsDivider()
                }
            } else {
                if (nativeProviders.isNotEmpty()) {
                    DictationSourceSettings(
                        providers = nativeProviders,
                        storedProvider = state.storedProviderId,
                        storedMode = s.transcriptionMode,
                        onSetProvider = onSetDictationProvider,
                        onSetMode = onSetTranscriptionMode,
                        realtimeUnavailable = realtimeDowngraded,
                    )
                } else if (state.providersLoaded) {
                    Text(
                        text = stringResource(R.string.settings_voice_no_provider),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(14.dp),
                    )
                    SettingsDivider()
                }
            }

            if (state.isOwner) {
                if (!credentialsOpen) {
                    SettingsLinkRow(
                        label = stringResource(R.string.settings_voice_credentials_manage),
                        description = stringResource(
                            if (s.voiceMode == VoiceInputMode.ASSISTANT) R.string.settings_voice_credentials_manage_assistant_hint
                            else R.string.settings_voice_credentials_manage_hint,
                        ),
                        onClick = { showCredentials = true },
                    )
                } else {
                    VoiceCredentialsPanel(
                        mode = s.voiceMode,
                        state = state,
                        onSaveKey = onSaveCredential,
                        onClearKey = onClearCredential,
                        onSaveOpenAiCompatible = onSaveOpenAiCompatible,
                        onSaveMaxDuration = onSaveMaxDuration,
                        onResetMaxDuration = onResetMaxDuration,
                    )
                }
                SettingsDivider()
            }

            SettingsRow(
                label = stringResource(R.string.settings_voice_language),
                value = languageLabel,
                onClick = { languagePickerOpen = true },
            )

            if (s.voiceMode == VoiceInputMode.ASSISTANT) {
                SettingsDivider()
                SettingsLinkRow(
                    label = stringResource(R.string.settings_voice_voice),
                    description = selectedVoiceName,
                    onClick = onOpenVoices,
                )
            }
        }

        if (s.voiceMode == VoiceInputMode.ASSISTANT) {
            SettingsSection(title = stringResource(R.string.settings_voice_behavior)) {
                SettingsChoiceGroup(
                    label = stringResource(R.string.settings_voice_opening),
                    // Web `settings.voice.opening.*.hint`: "Greet me"/"Brief me" alone
                    // never says what the assistant actually does on connect.
                    options = listOf(
                        SettingsChoice(
                            value = false,
                            label = stringResource(R.string.settings_voice_opening_greet),
                            description = stringResource(R.string.settings_voice_opening_greet_description),
                        ),
                        SettingsChoice(
                            value = true,
                            label = stringResource(R.string.settings_voice_opening_brief),
                            description = stringResource(R.string.settings_voice_opening_brief_description),
                        ),
                    ),
                    selected = s.proactiveOpening,
                    onSelect = onSetProactiveOpening,
                )
                SettingsDivider()
                SettingsChoiceGroup(
                    label = stringResource(R.string.settings_voice_response_length),
                    // Web `settings.voice.responseLength.*.hint`: what each length means,
                    // in the row it belongs to (the web prints the chosen one's sentence
                    // under the control; a phone has the room for all three).
                    options = listOf(
                        SettingsChoice(
                            value = VoiceResponseLength.BRIEF,
                            label = stringResource(R.string.settings_voice_length_brief),
                            description = stringResource(R.string.settings_voice_length_brief_description),
                        ),
                        SettingsChoice(
                            value = VoiceResponseLength.BALANCED,
                            label = stringResource(R.string.settings_voice_length_balanced),
                            description = stringResource(R.string.settings_voice_length_balanced_description),
                        ),
                        SettingsChoice(
                            value = VoiceResponseLength.DETAILED,
                            label = stringResource(R.string.settings_voice_length_detailed),
                            description = stringResource(R.string.settings_voice_length_detailed_description),
                        ),
                    ),
                    selected = s.responseLength,
                    onSelect = onSetResponseLength,
                    columns = 3,
                )
                SettingsDivider()
                SettingsLinkRow(
                    label = stringResource(R.string.settings_voice_advanced),
                    description = stringResource(R.string.settings_voice_advanced_summary),
                    onClick = onOpenAdvanced,
                )
            }
        }
    }

    if (languagePickerOpen) {
        HapiAlertDialog(
            onDismissRequest = { languagePickerOpen = false },
            title = { Text(stringResource(R.string.settings_voice_language)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    LanguageOptionRow(
                        label = stringResource(R.string.settings_dictation_language_auto),
                        selected = state.language == null,
                        onClick = {
                            onSetLanguage(null)
                            languagePickerOpen = false
                        },
                    )
                    DICTATION_LANGUAGES.forEach { lang ->
                        LanguageOptionRow(
                            label = lang.label,
                            selected = state.language == lang.code,
                            onClick = {
                                onSetLanguage(lang.code)
                                languagePickerOpen = false
                            },
                        )
                    }
                }
            },
            confirmButton = {
                HapiDialogDismissButton(label = stringResource(R.string.home_cancel), onClick = { languagePickerOpen = false })
            },
        )
    }
}

/**
 * Web `useVoiceInputPreferences`: stored mode, then first advertised mode, then standard.
 * [realtimeUnavailable] names the providers whose advertised realtime mode this build cannot
 * run ([realtimeDowngradedProviders]): their page says so instead of silently offering Standard.
 */
@Composable
internal fun DictationSourceSettings(
    providers: List<TranscriptionProviderInfo>,
    storedProvider: String?,
    storedMode: String,
    onSetProvider: (String) -> Unit,
    onSetMode: (String) -> Unit,
    realtimeUnavailable: Set<String> = emptySet(),
) {
    val activeProvider = providers.firstOrNull { it.id == storedProvider } ?: providers.firstOrNull() ?: return
    SettingsChoiceGroup(
        label = stringResource(R.string.settings_dictation_provider),
        options = providers.map { SettingsChoice(value = it.id, label = it.label) },
        selected = activeProvider.id,
        onSelect = { providerId ->
            onSetProvider(providerId)
            val nextMode = resolveCaptureMode(providers.first { it.id == providerId }.modes, storedMode)
            if (nextMode != storedMode) onSetMode(nextMode)
        },
    )
    SettingsDivider()
    val modes = activeProvider.modes
    if (modes.size > 1) {
        SettingsChoiceGroup(
            label = stringResource(R.string.settings_voice_transcription_mode),
            options = modes.map { mode ->
                val realtime = mode == "realtime"
                SettingsChoice(
                    value = mode,
                    label = stringResource(
                        if (realtime) R.string.settings_voice_transcription_mode_realtime
                        else R.string.settings_voice_transcription_mode_standard,
                    ),
                    description = stringResource(
                        if (realtime) R.string.settings_voice_transcription_mode_realtime_hint
                        else R.string.settings_voice_transcription_mode_standard_hint,
                    ),
                )
            },
            selected = resolveCaptureMode(modes, storedMode),
            onSelect = onSetMode,
        )
        SettingsDivider()
    }
    // The hub advertises realtime for this provider but no Android adapter exists, so the take is
    // standard: no interim text while speaking, the transcript lands once the recording stops.
    if (activeProvider.id in realtimeUnavailable) {
        Text(
            text = stringResource(R.string.settings_voice_transcription_standard_fallback, activeProvider.label),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
                .testTag("voice-transcription-standard-fallback"),
        )
        SettingsDivider()
    }
}

/**
 * The providers whose hub-advertised `realtime` mode [availableDictationProviders] drops because
 * this build has no adapter for them (OpenAI's Realtime protocol is still a spike): their settings
 * read Standard only, with a note that says why.
 */
internal fun realtimeDowngradedProviders(providers: List<TranscriptionProviderInfo>): Set<String> =
    providers.filter { provider -> "realtime" in provider.modes && provider.id !in PRODUCTION_REALTIME_PROVIDERS }
        .map { it.id }
        .toSet()

internal fun nativeDictationProviders(providers: List<TranscriptionProviderInfo>): List<TranscriptionProviderInfo> =
    availableDictationProviders(providers, PRODUCTION_REALTIME_PROVIDERS)

private fun resolveCaptureMode(modes: List<String>, storedMode: String): String =
    storedMode.takeIf { it in modes } ?: modes.firstOrNull() ?: "standard"

@Composable
private fun LanguageOptionRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 4.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) tokens.link else tokens.fg,
        )
    }
}

/** Masks every typed character, the way a credential field should. */
private val MaskedCredentialTransformation = VisualTransformation { text ->
    TransformedText(AnnotatedString("•".repeat(text.text.length)), OffsetMapping.Identity)
}

/**
 * Web `TranscriptionProviderOnboard` as the Voice page's panel: the hint for
 * the mode, the provider picker (the curated presets, plus legacy providers
 * only while the hub holds their keys), the standing of the chosen one
 * ("Configured via environment: sk-…1234", and the environment lock where it
 * applies), the masked field with its two placeholders, the OpenAI-compatible
 * endpoint's fields, the ElevenLabs max-duration trio with its range check, and
 * Save / Clear with the hub's answer underneath.
 */
@Composable
private fun VoiceCredentialsPanel(
    mode: VoiceInputMode,
    state: VoiceSettingsUiState,
    onSaveKey: (String, String) -> Unit,
    onClearKey: (String) -> Unit,
    onSaveOpenAiCompatible: (String, String, String) -> Unit,
    onSaveMaxDuration: (Int) -> Unit,
    onResetMaxDuration: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val credentials = state.credentials
    val busy = state.credentialsBusy
    // Web: the list follows the hub's credentials; a provider whose key was
    // cleared leaves it, and a selection that left falls back to the first.
    val providers = remember(mode, credentials) { credentialProviders(mode, credentials) }
    var pickedProvider by remember(mode) { mutableStateOf(providers.first()) }
    val selectedProvider = providers.firstOrNull { it == pickedProvider } ?: providers.first()
    var credentialDraft by remember(selectedProvider) { mutableStateOf("") }
    // Seed the editable endpoint fields so Save does not treat blanks as Clear.
    var baseUrlDraft by remember(credentials) { mutableStateOf(credentials?.openaiCompatible?.baseUrl ?: "") }
    var modelDraft by remember(credentials) { mutableStateOf(credentials?.openaiCompatible?.model ?: "") }
    var durationDraft by remember(credentials) {
        mutableStateOf((credentials?.elevenLabsMaxDurationSeconds?.value ?: VOICE_MAX_DURATION_DEFAULT_SECONDS).toString())
    }
    var durationInvalid by remember { mutableStateOf(false) }

    val selected = credentialStanding(credentials, selectedProvider)
    val compatible = credentials?.openaiCompatible
    val baseUrlEditable = compatible?.baseUrlEditable != false
    val modelEditable = compatible?.modelEditable != false
    val credentialEditable = if (selectedProvider == "openai-compatible") compatible?.providerCredential?.editable != false else selected?.editable != false
    val minSeconds = VOICE_MAX_DURATION_MIN_SECONDS.toString()
    val maxSeconds = VOICE_MAX_DURATION_MAX_SECONDS.toString()

    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            text = stringResource(
                if (mode == VoiceInputMode.ASSISTANT) R.string.settings_voice_credentials_assistant_hint
                else R.string.settings_voice_credentials_hint,
            ),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.testTag("voice-cred-hint"),
        )
        // web: a "Provider" label over its select; the grid of the page's own choice cells.
        SettingsChoiceGroup(
            label = stringResource(R.string.settings_voice_credentials_provider),
            options = providers.map { id -> SettingsChoice(value = id, label = credentialProviderLabel(id)) },
            selected = selectedProvider,
            onSelect = {
                pickedProvider = it
                credentialDraft = ""
            },
        )

        if (selected?.configured == true) {
            Text(
                text = stringResource(
                    R.string.settings_voice_credentials_configured_as,
                    stringResource(
                        if (selected.source == "env") R.string.settings_voice_credentials_source_env
                        else R.string.settings_voice_credentials_source_settings,
                    ),
                    selected.hint ?: "••••",
                ),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("voice-cred-standing"),
            )
        }

        if (selectedProvider == "openai-compatible") {
            HapiTextField(
                value = baseUrlDraft,
                onValueChange = { baseUrlDraft = it },
                placeholder = "https://gateway.invalid/v1",
                label = stringResource(R.string.settings_voice_credentials_base_url),
                onDone = {},
                onEscape = {},
                tag = "voice-cred-base-url",
                enabled = !busy && baseUrlEditable,
            )
            HapiTextField(
                value = modelDraft,
                onValueChange = { modelDraft = it },
                placeholder = "whisper-large-v3",
                label = stringResource(R.string.settings_voice_credentials_model),
                onDone = {},
                onEscape = {},
                tag = "voice-cred-model",
                enabled = !busy && modelEditable,
            )
        }

        // web: a masked input — the credential is never shown as typed.
        OutlinedTextField(
            value = credentialDraft,
            onValueChange = { credentialDraft = it },
            label = { Text(stringResource(R.string.settings_voice_credentials_provider_credential)) },
            placeholder = {
                Text(
                    stringResource(
                        if (selected?.configured == true) R.string.settings_voice_credentials_credential_replace
                        else R.string.settings_voice_credentials_credential_placeholder,
                    ),
                )
            },
            singleLine = true,
            enabled = !busy && credentialEditable,
            visualTransformation = MaskedCredentialTransformation,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Text, autoCorrectEnabled = false, imeAction = ImeAction.Done),
            modifier = Modifier.fillMaxWidth().testTag("voice-cred-credential"),
        )

        if (selected?.editable == false) {
            Text(
                text = stringResource(R.string.settings_voice_credentials_env_locked),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("voice-cred-env-locked"),
            )
        }

        if (selectedProvider == "elevenlabs") {
            val duration = credentials?.elevenLabsMaxDurationSeconds
            val durationEditable = duration?.editable != false
            SettingsDivider()
            HapiTextField(
                value = durationDraft,
                onValueChange = { durationDraft = it },
                placeholder = VOICE_MAX_DURATION_DEFAULT_SECONDS.toString(),
                label = stringResource(R.string.settings_voice_credentials_max_duration),
                onDone = {},
                onEscape = {},
                tag = "voice-cred-max-duration",
                enabled = !state.maxDurationBusy && durationEditable,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, autoCorrectEnabled = false, imeAction = ImeAction.Done),
            )
            Text(
                text = stringResource(R.string.settings_voice_credentials_max_duration_hint, minSeconds, maxSeconds),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
            )
            if (!durationEditable) {
                Text(stringResource(R.string.settings_voice_credentials_env_locked), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
            }
            if (durationInvalid) {
                Text(
                    text = stringResource(R.string.settings_voice_credentials_max_duration_invalid, minSeconds, maxSeconds),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    modifier = Modifier.testTag("voice-cred-max-duration-invalid"),
                )
            }
            state.maxDurationError?.let { message ->
                Text(
                    text = message.ifBlank { stringResource(R.string.settings_voice_credentials_save_failed) },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                )
            }
            if (state.maxDurationNotice == CredentialNotice.MAX_DURATION_SAVED) {
                Text(
                    text = stringResource(R.string.settings_voice_credentials_max_duration_saved),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.testTag("voice-cred-max-duration-saved"),
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                HapiButton(
                    label = stringResource(R.string.settings_voice_credentials_max_duration_save),
                    // web: the range check runs on click, and says so under the field.
                    onClick = {
                        val seconds = parseVoiceMaxDuration(durationDraft)
                        durationInvalid = seconds == null
                        seconds?.let(onSaveMaxDuration)
                    },
                    enabled = !state.maxDurationBusy && durationEditable,
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Filled,
                )
                if (duration?.source == "settings") {
                    HapiButton(
                        label = stringResource(R.string.settings_voice_credentials_max_duration_reset),
                        onClick = onResetMaxDuration,
                        enabled = !state.maxDurationBusy && durationEditable,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                    )
                }
            }
        }

        state.credentialsError?.let { message ->
            Text(
                text = message.ifBlank { stringResource(R.string.settings_voice_credentials_save_failed) },
                style = MaterialTheme.typography.bodySmall,
                color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                modifier = Modifier.testTag("voice-cred-error"),
            )
        }
        state.credentialsNotice?.let { notice ->
            Text(
                text = stringResource(
                    if (notice == CredentialNotice.CLEARED) R.string.settings_voice_credentials_cleared
                    else R.string.settings_voice_credentials_saved,
                ),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("voice-cred-notice"),
            )
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HapiButton(
                label = stringResource(R.string.settings_voice_credentials_save),
                onClick = {
                    if (selectedProvider == "openai-compatible") {
                        onSaveOpenAiCompatible(baseUrlDraft, modelDraft, credentialDraft)
                    } else {
                        onSaveKey(selectedProvider, credentialDraft)
                    }
                    credentialDraft = ""
                },
                enabled = !busy && selected?.editable != false &&
                    (selectedProvider == "openai-compatible" || credentialDraft.isNotBlank()),
                size = HapiButtonSize.Small,
                variant = HapiButtonVariant.Filled,
            )
            // web: a compatible entry clears what it has; a key clears when one is stored and editable.
            val canClearCompatible = selectedProvider == "openai-compatible" &&
                ((baseUrlEditable && !compatible?.baseUrl.isNullOrBlank()) ||
                    (modelEditable && !compatible?.model.isNullOrBlank()) ||
                    (credentialEditable && compatible?.providerCredential?.configured == true))
            if (canClearCompatible || (selectedProvider != "openai-compatible" && selected?.configured == true && selected.editable)) {
                HapiButton(
                    label = stringResource(R.string.settings_voice_credentials_clear),
                    onClick = { onClearKey(selectedProvider) },
                    enabled = !busy,
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Outline,
                )
            }
        }
    }
}

/** Web `providerLabel`: the brands by name, the two backends and the endpoint in the user's words. */
@Composable
private fun credentialProviderLabel(provider: String): String = when (provider) {
    "openai-compatible" -> stringResource(R.string.settings_voice_credentials_openai_compatible)
    "gemini-live" -> stringResource(R.string.settings_voice_credentials_gemini_live)
    "qwen-realtime" -> stringResource(R.string.settings_voice_credentials_qwen_realtime)
    "elevenlabs" -> "ElevenLabs"
    "openai" -> "OpenAI"
    "groq" -> "Groq"
    "deepgram" -> "Deepgram"
    else -> provider
}

/**
 * Whether a voice's preview can play (web `voice-voices.tsx`'s `canPreview`): the
 * previews come from ElevenLabs, so they need that backend **and** the voice's
 * own URL. Anything else is a button that says why it is off instead.
 */
internal fun voicePreviewAvailable(backend: String?, previewUrl: String?): Boolean =
    backend == "elevenlabs" && !previewUrl.isNullOrBlank()

/**
 * The sentence a disabled preview button carries: the backend is ElevenLabs and
 * the voice has no URL (`preview.unavailable`), or the backend is not ElevenLabs
 * at all (`preview.elevenlabsOnly`) — the web's two `title`s.
 */
internal fun voicePreviewUnavailableReasonRes(backend: String?): Int =
    if (backend == "elevenlabs") R.string.settings_voice_preview_unavailable
    else R.string.settings_voice_preview_elevenlabs_only

@Composable
fun SettingsVoiceVoicesScreen(
    viewModel: VoiceSettingsViewModel,
    onBack: () -> Unit,
) {
    val state by viewModel.state.collectAsState()
    LaunchedEffect(viewModel) { viewModel.start() }
    DisposableEffect(viewModel) {
        onDispose { viewModel.stopPreview() }
    }
    SettingsVoiceVoicesContent(
        state = state,
        onSelectVoice = viewModel::setVoice,
        onTogglePreview = viewModel::togglePreviewVoice,
        onBack = onBack,
    )
}

@Composable
internal fun SettingsVoiceVoicesContent(
    state: VoiceSettingsUiState,
    onSelectVoice: (String?) -> Unit,
    onTogglePreview: (VoiceInfo) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val selectedVoiceId = state.settings.voiceIdFor(state.effectiveBackend)
    SettingsPage(
        title = stringResource(R.string.settings_voice_voice),
        onBack = onBack,
        description = stringResource(R.string.settings_voice_voices_description),
        modifier = modifier,
    ) {
        // ElevenLabs ConvAI cannot run natively (the WebRTC dependency decision is outstanding), so
        // its catalog is not offered as a choice: the page states the situation instead of pretending.
        if (state.effectiveBackend == "elevenlabs") {
            SettingsSection(title = null) {
                Text(
                    text = stringResource(R.string.settings_voice_elevenlabs_convai_unavailable),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)
                        .testTag("voice-elevenlabs-unavailable"),
                )
            }
        } else {
            // Web `voice-voices.tsx`: the preview button is on **every** row — a row
            // that cannot play one shows it disabled rather than losing it, and the
            // section says why in one sentence below the list.
            val previewReason = stringResource(voicePreviewUnavailableReasonRes(state.effectiveBackend))
            val anyPreviewable = state.voices.any { voicePreviewAvailable(state.effectiveBackend, it.previewUrl) }
            SettingsSection(title = null) {
                VoiceChoiceRow(
                    name = stringResource(R.string.settings_voice_voice_default),
                    description = null,
                    selected = selectedVoiceId == null,
                    canPreview = false,
                    previewReason = previewReason,
                    playing = false,
                    onSelect = { onSelectVoice(null) },
                    onPreview = {},
                )
                state.voices.forEach { voice ->
                    SettingsDivider()
                    val playable = voicePreviewAvailable(state.effectiveBackend, voice.previewUrl)
                    VoiceChoiceRow(
                        name = voice.name,
                        description = voice.description,
                        selected = selectedVoiceId == voice.id,
                        canPreview = playable,
                        previewReason = if (playable) null else previewReason,
                        playing = state.playingVoiceId == voice.id,
                        onSelect = { onSelectVoice(voice.id) },
                        onPreview = { onTogglePreview(voice) },
                        modifier = Modifier.testTag("voice-option-${voice.id}"),
                    )
                }
                if (state.voices.isNotEmpty() && !anyPreviewable) {
                    SettingsDivider()
                    Text(
                        text = previewReason,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
                            .testTag("voice-preview-reason"),
                    )
                }
            }
        }
    }
}

/**
 * One voice of the list: the name and its description, and the preview button —
 * which is always drawn, since a row without one reads as "this voice has no
 * preview" when the truth is "no preview is possible here". A disabled button
 * carries the reason the section spells out below the list
 * ([voicePreviewUnavailableReasonRes]).
 */
@Composable
internal fun VoiceChoiceRow(
    name: String,
    description: String?,
    selected: Boolean,
    canPreview: Boolean,
    playing: Boolean,
    onSelect: () -> Unit,
    onPreview: () -> Unit,
    modifier: Modifier = Modifier,
    previewReason: String? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = name,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                color = if (selected) tokens.link else tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!description.isNullOrBlank()) {
                Text(
                    text = description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                )
            }
        }
        HapiButton(
            label = stringResource(if (playing) R.string.settings_voice_preview_stop else R.string.settings_voice_preview_play),
            onClick = onPreview,
            enabled = canPreview,
            size = HapiButtonSize.Small,
            variant = HapiButtonVariant.Outline,
            // TalkBack: "Preview voice, disabled, <why>" — the button keeps its name.
            modifier = if (!canPreview && previewReason != null) {
                Modifier.semantics { stateDescription = previewReason }
            } else {
                Modifier
            },
        )
    }
}

@Composable
fun SettingsVoiceAdvancedScreen(
    viewModel: VoiceSettingsViewModel,
    onBack: () -> Unit,
) {
    val state by viewModel.state.collectAsState()
    LaunchedEffect(viewModel) { viewModel.start() }

    SettingsVoiceAdvancedContent(
        settings = state.settings,
        effectiveBackend = state.effectiveBackend,
        onSetPreset = viewModel::setPreset,
        onSetIdentity = viewModel::setIdentity,
        onSetCharacter = viewModel::setCharacter,
        onResetIdentity = viewModel::resetIdentity,
        onResetCharacter = viewModel::resetCharacter,
        onAppendPresetDelivery = viewModel::appendPresetDeliveryToCharacter,
        onResetPersonalityLayers = viewModel::resetVoicePersonalityLayers,
        onSetGeminiAffectiveDialog = viewModel::setGeminiAffectiveDialog,
        diagnostics = state.diagnostics,
        onBack = onBack,
    )
}

/**
 * Web `VoicePersonaControls` + `VoiceSoundsControls` on the Advanced page. The
 * persona is three collapsible parts, as on the web: the identity and the
 * character layers (the web's `maxLength` of 8 000 and 16 000, each with its
 * customized-or-default mark and reset, the character one also offering to
 * append the preset's delivery text and to reset both layers), then the
 * speaking style preset with the web's hint, the selected preset's
 * description, and — once anything differs from the defaults — the composed
 * note and the "customized" badge. The sounds are per backend: the Gemini Live
 * affective-dialog switch, the Qwen note, and the select-a-backend note.
 *
 * P6e: the chimes and the diagnostic transcript log are gone — they were
 * persisted with no reader and no web counterpart, so nothing here pretends
 * to switch them.
 *
 * P6g: under the sounds sits the web's diagnostics card, read-only — the
 * backend, the language, the prompt budget, the composed size in bytes and
 * whether that budget trimmed the prompt. No control on it writes anything.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun SettingsVoiceAdvancedContent(
    settings: VoiceSettings,
    onSetPreset: (VoicePersonalityPreset) -> Unit,
    onSetIdentity: (String) -> Unit,
    onSetCharacter: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    effectiveBackend: String? = null,
    onResetIdentity: () -> Unit = {},
    onResetCharacter: () -> Unit = {},
    onAppendPresetDelivery: () -> Unit = {},
    onResetPersonalityLayers: () -> Unit = {},
    onSetGeminiAffectiveDialog: (Boolean) -> Unit = {},
    diagnostics: VoicePromptDiagnostics = VoicePromptDiagnostics(),
) {
    var identityOpen by rememberSaveable { mutableStateOf(false) }
    var characterOpen by rememberSaveable { mutableStateOf(false) }
    var presetOpen by rememberSaveable { mutableStateOf(false) }
    val usingDefaults = settings.isDefaultPersonality
    val presetSnippet = settings.presetDeliverySnippet

    SettingsPage(
        title = stringResource(R.string.settings_voice_advanced),
        onBack = onBack,
        description = stringResource(R.string.settings_voice_advanced_hint),
        modifier = modifier,
    ) {
        SettingsSection(title = null) {
            PersonaSectionHeader(
                title = stringResource(R.string.settings_voice_identity_title),
                expanded = identityOpen,
                onToggle = { identityOpen = !identityOpen },
                tag = "voice-identity-header",
            )
            if (identityOpen) {
                PersonaBody {
                    Text(
                        text = stringResource(R.string.settings_voice_identity_layer_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                    PersonaEditor(
                        value = settings.identity,
                        onValueChange = onSetIdentity,
                        maxLength = VOICE_IDENTITY_MAX_LENGTH,
                        placeholder = DEFAULT_VOICE_IDENTITY,
                        tag = "voice-identity-input",
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = stringResource(
                                if (settings.identity.isNotBlank()) R.string.settings_voice_identity_customized
                                else R.string.settings_voice_identity_default,
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.weight(1f).testTag("voice-identity-status"),
                        )
                        HapiButton(
                            label = stringResource(R.string.settings_voice_identity_reset),
                            onClick = onResetIdentity,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                            modifier = Modifier.testTag("voice-identity-reset"),
                        )
                    }
                }
            }
            SettingsDivider()

            PersonaSectionHeader(
                title = stringResource(R.string.settings_voice_character_title),
                expanded = characterOpen,
                onToggle = { characterOpen = !characterOpen },
                tag = "voice-character-header",
            )
            if (characterOpen) {
                PersonaBody {
                    Text(
                        text = stringResource(R.string.settings_voice_character_layer_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                    PersonaEditor(
                        value = settings.character,
                        onValueChange = onSetCharacter,
                        maxLength = VOICE_CHARACTER_MAX_LENGTH,
                        placeholder = DEFAULT_VOICE_CHARACTER,
                        tag = "voice-character-input",
                    )
                    // Three buttons wrap on a phone where the web's row has the width not to.
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        HapiButton(
                            label = stringResource(R.string.settings_voice_character_reset),
                            onClick = onResetCharacter,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                            modifier = Modifier.testTag("voice-character-reset"),
                        )
                        // web: the button shows only while the preset has delivery text to append.
                        if (presetSnippet.isNotBlank()) {
                            HapiButton(
                                label = stringResource(R.string.settings_voice_character_append_preset),
                                onClick = onAppendPresetDelivery,
                                size = HapiButtonSize.Small,
                                variant = HapiButtonVariant.Outline,
                                modifier = Modifier.testTag("voice-character-append-preset"),
                            )
                        }
                        HapiButton(
                            label = stringResource(R.string.settings_voice_layers_reset_all),
                            onClick = onResetPersonalityLayers,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                            modifier = Modifier.testTag("voice-layers-reset-all"),
                        )
                    }
                }
            }
            SettingsDivider()

            PersonaSectionHeader(
                title = stringResource(R.string.settings_voice_preset),
                expanded = presetOpen,
                onToggle = { presetOpen = !presetOpen },
                tag = "voice-preset-header",
                badge = if (usingDefaults) null else ({ CustomizedBadge() }),
            )
            if (presetOpen) {
                PersonaBody {
                    Text(
                        text = stringResource(R.string.settings_voice_preset_sliders_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                    SettingsChoiceGroup(
                        label = stringResource(R.string.settings_voice_preset),
                        showLabel = false,
                        options = VoicePersonalityPreset.entries.map { p ->
                            SettingsChoice(value = p, label = stringResource(presetLabelRes(p)))
                        },
                        selected = settings.preset,
                        onSelect = onSetPreset,
                    )
                    // web: the description under the select is the selected preset's.
                    Text(
                        text = stringResource(presetDescriptionRes(settings.preset)),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.testTag("voice-preset-description"),
                    )
                    if (!usingDefaults) {
                        Text(
                            text = stringResource(R.string.settings_voice_layers_composed_note),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.testTag("voice-layers-composed-note"),
                        )
                    }
                }
            }
        }

        // web `VoiceSoundsControls`: what the section holds depends on the backend; ElevenLabs has only
        // TTS sliders there, and natively no sounds at all — so it gets no (empty) section.
        if (effectiveBackend != "elevenlabs") {
            SettingsSection(title = stringResource(R.string.settings_voice_sounds_title)) {
                when (effectiveBackend) {
                    null -> SoundsNote(
                        stringResource(R.string.settings_voice_tuning_select_backend),
                        tag = "voice-sounds-select-backend",
                    )
                    "gemini-live" -> {
                        Text(
                            text = stringResource(R.string.settings_voice_tuning_gemini),
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Medium,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                        )
                        SettingsSwitchRow(
                            label = stringResource(R.string.settings_voice_tuning_affective_dialog),
                            checked = settings.geminiAffectiveDialog,
                            onCheckedChange = onSetGeminiAffectiveDialog,
                            modifier = Modifier.testTag("voice-affective-dialog"),
                        )
                        SettingsDivider()
                        SoundsNote(stringResource(R.string.settings_voice_tuning_affective_dialog_hint))
                    }
                    "qwen-realtime" -> SoundsNote(
                        stringResource(R.string.settings_voice_tuning_qwen_hint),
                        tag = "voice-sounds-qwen-hint",
                    )
                }
            }
        }

        // web `VoiceDiagnosticsControls`: what a session hands the backend, read-only — the
        // backend and language in play, the prompt budget, the composed size in bytes, and
        // whether that budget had to trim it. P6g: the composed prompt had no reader here, so
        // an identity long enough to hit ElevenLabs' wire cap was trimmed without a word.
        SettingsSection(
            title = stringResource(R.string.settings_voice_diagnostics_title),
            description = stringResource(R.string.settings_voice_diagnostics_hint),
            modifier = Modifier.testTag("voice-diagnostics"),
        ) {
            val provider = diagnostics.backend?.let { VoiceCatalogs.backendLabel(it) }
                ?: stringResource(R.string.settings_voice_diagnostics_none)
            val language = findDictationLanguage(diagnostics.language)?.label
                ?: stringResource(R.string.settings_dictation_language_auto)
            val budget = diagnostics.wireBudgetBytes
                ?.let { stringResource(R.string.settings_voice_diagnostics_budget_wire, it) }
                ?: stringResource(R.string.settings_voice_diagnostics_budget_storage, diagnostics.storageBudgetChars)
            SettingsRow(
                label = stringResource(R.string.settings_voice_diagnostics_provider),
                value = provider,
                modifier = Modifier.testTag("voice-diagnostics-provider"),
            )
            SettingsDivider()
            SettingsRow(
                label = stringResource(R.string.settings_voice_diagnostics_language),
                value = language,
                modifier = Modifier.testTag("voice-diagnostics-language"),
            )
            SettingsDivider()
            SettingsRow(
                label = stringResource(R.string.settings_voice_diagnostics_budget),
                value = budget,
                modifier = Modifier.testTag("voice-diagnostics-budget"),
            )
            SettingsDivider()
            SettingsRow(
                label = stringResource(R.string.settings_voice_diagnostics_composed),
                value = stringResource(R.string.settings_voice_diagnostics_composed_bytes, diagnostics.composedBytes),
                modifier = Modifier.testTag("voice-diagnostics-composed"),
            )
            SettingsDivider()
            // Only a backend with a wire cap trims; the row states either verdict.
            SettingsRow(
                label = stringResource(R.string.settings_voice_diagnostics_trimming),
                value = stringResource(
                    if (diagnostics.truncated) R.string.settings_voice_diagnostics_trimmed
                    else R.string.settings_voice_diagnostics_intact,
                ),
                modifier = Modifier.testTag("voice-diagnostics-trimming"),
            )
            // Web `VoiceDiagnosticsControls`'s `contextNotice` line: what the last voice session
            // said of its context (history streamed after connect, or shortened to the wire).
            // A session with nothing to report leaves no row at all, as the web renders none.
            diagnostics.contextNotice?.let { notice ->
                SettingsDivider()
                SettingsRow(
                    label = stringResource(R.string.settings_voice_context_notice),
                    value = notice,
                    modifier = Modifier.testTag("voice-diagnostics-context-notice"),
                )
            }
            SettingsDivider()
            // Web `settings.voice.fixtures.title` block: the shipped rules, read-only, folded away
            // until asked for, and only the sections this backend is handed.
            VoiceFixturesBlock(preview = diagnostics.fixturesPreview)
        }
    }
}

/**
 * The web's fixtures block (`VoiceAdvancedControls.tsx`): a fold row with the
 * title and a chevron that turns, and — once open — the web's hint over the
 * document in a scrollable monospace panel. Nothing here writes: the fixtures
 * ship with the app and change only when it is upgraded.
 */
@Composable
private fun VoiceFixturesBlock(preview: String) {
    var open by rememberSaveable { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    PersonaSectionHeader(
        title = stringResource(R.string.settings_voice_fixtures_title),
        expanded = open,
        onToggle = { open = !open },
        tag = "voice-fixtures-header",
    )
    if (open) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(bottom = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.settings_voice_fixtures_hint),
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
            )
            // The web's `<pre>`: `max-h-48 overflow-auto`, a hairline, the page's colour,
            // 10px monospace, its wrapping kept.
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 240.dp)
                    .verticalScroll(rememberScrollState())
                    .border(1.dp, tokens.border, RoundedCornerShape(8.dp))
                    .background(tokens.bg)
                    .padding(8.dp)
                    .testTag("voice-fixtures-body"),
            ) {
                Text(
                    text = preview,
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = tokens.hint,
                )
            }
        }
    }
}

/** One collapsible part of the persona: its title, an optional badge, and a chevron that turns as the web's does. */
@Composable
private fun PersonaSectionHeader(
    title: String,
    expanded: Boolean,
    onToggle: () -> Unit,
    tag: String,
    badge: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onToggle)
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
            color = tokens.fg,
            modifier = Modifier.weight(1f),
        )
        badge?.invoke()
        Icon(
            imageVector = HapiIcons.Chevron,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(16.dp).rotate(if (expanded) 90f else 0f),
        )
    }
}

/** The open body of a persona part: the web's `bg-[var(--app-subtle-bg)]/40 px-3 py-2 space-y-2`. */
@Composable
private fun PersonaBody(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.hapiTokens.subtleBg.copy(alpha = 0.4f))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

/**
 * The web's textarea for a prompt layer (`rows` 6 and 8, `maxLength`): the
 * bundled default text as the placeholder, so an empty field reads as "the
 * default", and typing past the web's cap is dropped as `maxLength` drops it.
 */
@Composable
private fun PersonaEditor(
    value: String,
    onValueChange: (String) -> Unit,
    maxLength: Int,
    placeholder: String,
    tag: String,
) {
    OutlinedTextField(
        value = value,
        onValueChange = { onValueChange(it.take(maxLength)) },
        placeholder = { Text(text = placeholder, style = MaterialTheme.typography.bodySmall) },
        modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp).testTag(tag),
        minLines = 4,
        maxLines = 12,
        textStyle = MaterialTheme.typography.bodySmall.copy(color = MaterialTheme.hapiTokens.fg),
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Default),
    )
}

/** web `rounded-full bg-[var(--app-link)]/15 px-2 py-0.5 text-[10px] text-[var(--app-link)]` */
@Composable
private fun CustomizedBadge(modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Text(
        text = stringResource(R.string.settings_voice_customized_badge),
        style = MaterialTheme.typography.labelSmall,
        color = tokens.link,
        modifier = modifier
            .clip(RoundedCornerShape(50))
            .background(tokens.link.copy(alpha = 0.15f))
            .padding(horizontal = 8.dp, vertical = 2.dp)
            .testTag("voice-customized-badge"),
    )
}

/** A line under a sounds control in the hint color (`px-3 py-3 text-xs`). */
@Composable
private fun SoundsNote(text: String, tag: String? = null) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.hapi.hint,
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp).let { if (tag != null) it.testTag(tag) else it },
    )
}

private fun presetLabelRes(preset: VoicePersonalityPreset): Int = when (preset) {
    VoicePersonalityPreset.BALANCED -> R.string.settings_voice_preset_balanced
    VoicePersonalityPreset.WARM -> R.string.settings_voice_preset_warm
    VoicePersonalityPreset.CALM -> R.string.settings_voice_preset_calm
    VoicePersonalityPreset.DIRECT -> R.string.settings_voice_preset_direct
    VoicePersonalityPreset.CUSTOM -> R.string.settings_voice_preset_custom
}

/** Web `VoicePersonalityPresetDefinition.descriptionKey`, the hint under the preset select. */
internal fun presetDescriptionRes(preset: VoicePersonalityPreset): Int = when (preset) {
    VoicePersonalityPreset.BALANCED -> R.string.settings_voice_preset_balanced_hint
    VoicePersonalityPreset.WARM -> R.string.settings_voice_preset_warm_hint
    VoicePersonalityPreset.CALM -> R.string.settings_voice_preset_calm_hint
    VoicePersonalityPreset.DIRECT -> R.string.settings_voice_preset_direct_hint
    VoicePersonalityPreset.CUSTOM -> R.string.settings_voice_preset_custom_hint
}
