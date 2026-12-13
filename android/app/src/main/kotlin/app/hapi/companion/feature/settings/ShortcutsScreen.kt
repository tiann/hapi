package app.hapi.companion.feature.settings

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class ShortcutsViewModel(
    private val prefs: ChatShortcutsPrefs,
    private val scope: CoroutineScope,
) {
    val shortcuts: StateFlow<ChatShortcuts> = prefs.shortcuts
        .stateIn(scope, SharingStarted.Eagerly, ChatShortcuts.DEFAULT)

    fun assign(action: ChatShortcutAction, shortcut: String?) {
        scope.launch {
            prefs.setShortcuts(shortcuts.value.withBinding(action, shortcut))
        }
    }

    fun resetDefaults() {
        scope.launch { prefs.setShortcuts(ChatShortcuts.DEFAULT) }
    }
}

@Composable
fun SettingsShortcutsScreen(
    viewModel: ShortcutsViewModel,
    onBack: () -> Unit,
) {
    val shortcuts by viewModel.shortcuts.collectAsState()
    SettingsShortcutsContent(
        shortcuts = shortcuts,
        onAssign = viewModel::assign,
        onResetDefaults = viewModel::resetDefaults,
        onBack = onBack,
    )
}

@Composable
internal fun SettingsShortcutsContent(
    shortcuts: ChatShortcuts,
    onAssign: (ChatShortcutAction, String?) -> Unit,
    onResetDefaults: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    var recording by remember { mutableStateOf<ChatShortcutAction?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    val invalidText = stringResource(R.string.settings_shortcuts_invalid)
    val actionLabels = ChatShortcutAction.entries.associateWith { stringResource(shortcutActionLabelRes(it)) }

    SettingsPage(
        title = stringResource(R.string.settings_shortcuts_title),
        onBack = onBack,
        description = stringResource(R.string.settings_shortcuts_description),
        modifier = modifier.onPreviewKeyEvent { event ->
            val active = recording ?: return@onPreviewKeyEvent false
            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
            val code = event.nativeKeyEvent.keyCode
            if (code == AndroidKeyEvent.KEYCODE_ESCAPE) {
                recording = null
                errorMsg = null
                return@onPreviewKeyEvent true
            }
            if (ChatShortcuts.isModifierOnlyKeyCode(code)) return@onPreviewKeyEvent true
            val parsed = ChatShortcuts.shortcutFromComposeKeyEvent(event)
            if (parsed == null || !ChatShortcuts.isAssignable(parsed)) {
                errorMsg = invalidText
                return@onPreviewKeyEvent true
            }
            val conflict = ChatShortcutAction.entries.firstOrNull { it != active && shortcuts[it] == parsed }
            if (conflict != null) {
                errorMsg = "${actionLabels[conflict]}"
                return@onPreviewKeyEvent true
            }
            onAssign(active, parsed)
            recording = null
            errorMsg = null
            true
        },
    ) {
        SettingsSection(title = stringResource(R.string.settings_category_chat)) {
            ChatShortcutAction.entries.forEachIndexed { idx, action ->
                if (idx > 0) SettingsDivider()
                val binding = shortcuts[action]
                val isRecording = recording == action
                val valueLabel = when {
                    isRecording -> stringResource(R.string.settings_shortcuts_record)
                    binding != null -> ChatShortcuts.formatLabel(binding)
                    else -> stringResource(R.string.settings_shortcuts_unassigned)
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                        .onFocusChanged { if (!it.hasFocus && isRecording) recording = null },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = actionLabels[action].orEmpty(),
                            style = MaterialTheme.typography.bodyLarge,
                            color = tokens.fg,
                        )
                        // Web `shortcuts.tsx:56-58`: the three effort rows say what they do —
                        // "Cycle reasoning effort" is the name, not the action. The sentence
                        // shows whether or not a key is bound (the row is where it is bound).
                        shortcutActionDescriptionRes(action)?.let { descriptionRes ->
                            Text(
                                text = stringResource(descriptionRes),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                            )
                        }
                        if (binding != null && ChatShortcuts.isComposerOnly(binding)) {
                            Text(
                                text = stringResource(R.string.settings_shortcuts_composer_only),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                            )
                        }
                    }
                    HapiButton(
                        label = valueLabel,
                        onClick = {
                            if (isRecording) {
                                recording = null
                                errorMsg = null
                            } else {
                                recording = action
                                errorMsg = null
                            }
                        },
                        size = HapiButtonSize.Small,
                        variant = if (isRecording) HapiButtonVariant.Filled else HapiButtonVariant.Outline,
                        modifier = Modifier.testTag("shortcut-bind-${action.storageKey}"),
                    )
                    HapiButton(
                        label = stringResource(R.string.settings_shortcuts_clear),
                        onClick = { onAssign(action, null) },
                        enabled = binding != null,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Secondary,
                        modifier = Modifier.testTag("shortcut-clear-${action.storageKey}"),
                    )
                }
            }
        }

        errorMsg?.let { msg ->
            val rendered = if (msg == invalidText) invalidText else stringResource(R.string.settings_shortcuts_conflict, msg)
            Text(
                text = rendered,
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.Medium,
                color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
            )
        }

        if (shortcuts != ChatShortcuts.DEFAULT) {
            HapiButton(
                label = stringResource(R.string.settings_shortcuts_reset),
                onClick = {
                    recording = null
                    errorMsg = null
                    onResetDefaults()
                },
                variant = HapiButtonVariant.Outline,
                modifier = Modifier.testTag("shortcuts-reset-button"),
            )
        }
    }
}

/**
 * The sentence under an action's name (web `settings.shortcuts.description.*`): only the three
 * reasoning-effort actions have one — the web prints them for `effort`, `effortDecrease` and
 * `effortIncrease` and for nothing else.
 */
private fun shortcutActionDescriptionRes(action: ChatShortcutAction): Int? = when (action) {
    ChatShortcutAction.EFFORT -> R.string.settings_shortcuts_description_effort
    ChatShortcutAction.EFFORT_DECREASE -> R.string.settings_shortcuts_description_effort_decrease
    ChatShortcutAction.EFFORT_INCREASE -> R.string.settings_shortcuts_description_effort_increase
    else -> null
}

private fun shortcutActionLabelRes(action: ChatShortcutAction): Int = when (action) {
    ChatShortcutAction.SEND -> R.string.settings_shortcuts_action_send
    ChatShortcutAction.PERMISSION -> R.string.settings_shortcuts_action_permission
    ChatShortcutAction.PLAN_MODE -> R.string.settings_shortcuts_action_plan_mode
    ChatShortcutAction.MODEL -> R.string.settings_shortcuts_action_model
    ChatShortcutAction.EFFORT -> R.string.settings_shortcuts_action_effort
    ChatShortcutAction.EFFORT_DECREASE -> R.string.settings_shortcuts_action_effort_decrease
    ChatShortcutAction.EFFORT_INCREASE -> R.string.settings_shortcuts_action_effort_increase
    ChatShortcutAction.DICTATION -> R.string.settings_shortcuts_action_dictation
    ChatShortcutAction.SCRATCHLIST -> R.string.settings_shortcuts_action_scratchlist
}
