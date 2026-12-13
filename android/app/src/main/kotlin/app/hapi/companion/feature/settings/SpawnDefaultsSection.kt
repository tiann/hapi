package app.hapi.companion.feature.settings

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.PeerSpawnDefaults

/**
 * The "agents" block of the General page (web `routes/settings/general.tsx`, its last block for the owner): the hub's
 * defaults for a new session and for a peer spawn, as `GET /api/hub-settings`'s `peerSpawnDefaults` gives them — which
 * agent, which permission mode, which model. Every change hands the three on together, and the page sends them in one
 * `PUT /api/hub-settings`, as the web's does.
 */
@Composable
internal fun SpawnDefaultsSection(defaults: PeerSpawnDefaults, onChange: (PeerSpawnDefaults) -> Unit) {
    val agent = defaults.agent.orEmpty()
    SettingsSection(
        title = stringResource(R.string.settings_section_agents),
        description = stringResource(R.string.settings_agents_description),
    ) {
        // Web: the creatable flavours, each named by its id, five to a row and with no label of their own (`hideLabel`).
        SettingsChoiceGroup(
            label = stringResource(R.string.settings_spawn_agent),
            showLabel = false,
            options = AgentFlavor.CREATABLE.map { SettingsChoice(value = it.id, label = it.id) },
            selected = agent,
            onSelect = { picked -> onChange(defaults.copy(agent = picked)) },
            columns = 5,
        )
        SettingsDivider()
        // The chosen agent's own modes (`getPermissionModesForFlavor`), named as the web names them, four to a row —
        // `grid-cols-2 sm:grid-cols-4`, so two on a phone and four on a wide column.
        // A mode the agent does not have is still what is sent until another is picked: the hub resolves it, as it does for the web.
        SettingsChoiceGroup(
            label = stringResource(R.string.settings_spawn_permission_mode),
            showLabel = false,
            options = PermissionModes.forFlavor(agent).map { SettingsChoice(value = it.wireId, label = it.label) },
            selected = defaults.permissionMode.orEmpty(),
            onSelect = { picked -> onChange(defaults.copy(permissionMode = picked)) },
            columns = 4,
        )
        SettingsDivider()
        SpawnModelField(model = defaults.models[agent].orEmpty(), onSave = { model -> onChange(defaults.copy(models = defaults.models + (agent to model))) })
    }
}

/**
 * The default model of the chosen agent (web `settings.general.peerSpawn.model`): a label with its note, the field under
 * them. The web saves when the field loses focus — which on a phone is not something that happens by itself (tapping past
 * a field leaves it focused here) — so the typed model is handed on when the keyboard goes away, when the field does lose
 * its focus, by the keyboard's own done, and on leaving the page with something typed: with what was typed, trimmed;
 * nothing is sent while it is what was already stored; empty clears that flavour's model (the web's clear sentinel).
 */
@Composable
private fun SpawnModelField(model: String, onSave: (String) -> Unit) {
    // The field follows the stored value until it is typed in; another value stored (another agent picked, a save answered)
    // starts it over (web `key={agent:model}`).
    var text by remember(model) { mutableStateOf(model) }
    // What has been handed on and not yet answered: the ways out (the keyboard gone, the focus lost, done, the page left)
    // may all come for the same words.
    var handed by remember(model) { mutableStateOf<String?>(null) }
    val save = {
        val typed = text.trim()
        if (typed != model && typed != handed) {
            handed = typed
            onSave(typed)
        }
    }
    val keyboardUp = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    LaunchedEffect(keyboardUp) { if (!keyboardUp) save() }
    val latest by rememberUpdatedState(save)
    DisposableEffect(Unit) { onDispose { latest() } }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp)) {
        // Web `SettingsRow`: the label, its note 2 under it, and what the row holds right under the note (no gap between).
        Text(text = stringResource(R.string.settings_spawn_model), style = SettingsLabelStyle, color = MaterialTheme.hapiTokens.fg)
        SettingsNote(stringResource(R.string.settings_spawn_model_desc))
        // Web: `w-full max-w-xs` (`widthIn` first: `fillMaxWidth` outside it would centre the narrower field in the row).
        // The box is tagged apart from the field in it: a tag on a text field measures its words, not the field.
        Box(Modifier.widthIn(max = 320.dp).fillMaxWidth().testTag("spawn-model-box")) {
            SpawnTextField(value = text, onValueChange = { text = it }, onDone = save)
        }
    }
}

/** The web's small text input (`rounded-lg border px-3 py-2 text-sm`): 38 tall with its hairline, 14/20, 12 and 8 inside. */
@Composable
private fun SpawnTextField(value: String, onValueChange: (String) -> Unit, onDone: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    var held by remember { mutableStateOf(false) }
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        textStyle = MaterialTheme.typography.bodyMedium.copy(color = tokens.fg),
        singleLine = true,
        cursorBrush = SolidColor(tokens.fg),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Text, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        modifier = modifier
            .height(38.dp)
            .onFocusChanged { state ->
                if (held && !state.hasFocus) onDone()
                held = state.hasFocus
            }
            .testTag("spawn-model")
            .border(1.dp, tokens.border, RoundedCornerShape(8.dp))
            .padding(1.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    )
}
