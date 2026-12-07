package app.hapi.companion.feature.agentterminal

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.terminal.MODIFIER_ALT
import app.hapi.companion.feature.terminal.MODIFIER_CTRL
import app.hapi.companion.feature.terminal.ModifierState
import app.hapi.companion.feature.terminal.TerminalConnectedColor
import app.hapi.companion.feature.terminal.TerminalStatus
import app.hapi.companion.feature.terminal.TerminalGrid
import app.hapi.companion.feature.terminal.TerminalTypeField
import app.hapi.companion.feature.terminal.TerminalTypeFieldState
import app.hapi.companion.feature.terminal.TerminalUiState
import app.hapi.companion.feature.terminal.applyModifierState
import app.hapi.companion.feature.terminal.shouldResetModifiers
import app.hapi.companion.ui.theme.hapi

/**
 * One agent-panel quick key: raw sequence, optional long-press alternate (web
 * `popup`), or a sticky modifier toggle (web `QuickInput`, `QUICK_INPUT_ROWS`).
 */
private data class AgentQuickKey(
    val label: String,
    /** Bytes sent on tap; null for modifier toggles. */
    val sequence: String? = null,
    /** Content description / accessibility label (English, like the web table). */
    val description: String,
    /** Present ⇒ the key toggles a sticky modifier instead of sending. */
    val modifier: String? = null,
    /** Long-press alternate (web long-press popup): label + sequence. */
    val longPress: Pair<String, String>? = null,
)

/**
 * Web `QUICK_INPUT_ROWS` (AgentTerminalView's compact touch input): two rows
 * of seven keys, with long-press alternates on `/` → `?` and `-` → `|`.
 */
private val AGENT_WEB_QUICK_KEY_ROWS: List<List<AgentQuickKey>> = listOf(
    listOf(
        AgentQuickKey("Esc", "\u001b", "Escape"),
        AgentQuickKey("/", "/", "Forward slash", longPress = "?" to "?"),
        AgentQuickKey("-", "-", "Hyphen", longPress = "|" to "|"),
        AgentQuickKey("Home", "\u001b[H", "Home"),
        AgentQuickKey("↑", "\u001b[A", "Arrow up"),
        AgentQuickKey("End", "\u001b[F", "End"),
        AgentQuickKey("PgUp", "\u001b[5~", "Page up"),
    ),
    listOf(
        AgentQuickKey("Tab", "\t", "Tab"),
        AgentQuickKey("Ctrl", description = "Control", modifier = MODIFIER_CTRL),
        AgentQuickKey("Alt", description = "Alternate", modifier = MODIFIER_ALT),
        AgentQuickKey("←", "\u001b[D", "Arrow left"),
        AgentQuickKey("↓", "\u001b[B", "Arrow down"),
        AgentQuickKey("→", "\u001b[C", "Arrow right"),
        AgentQuickKey("PgDn", "\u001b[6~", "Page down"),
    ),
)

/**
 * Android-only third row: the keys a phone keyboard cannot be trusted to
 * deliver. Backspace is the fallback for an IME whose delete never reaches
 * the typing field (soft deletion goes through the retained buffer), Ctrl+C
 * interrupts the agent, Enter submits when the IME hides its action key.
 */
private val AGENT_ANDROID_QUICK_KEY_ROW: List<AgentQuickKey> = listOf(
    AgentQuickKey("⌫", "\u007f", "Backspace"),
    AgentQuickKey("Ctrl+C", "\u0003", "Interrupt process"),
    AgentQuickKey("Enter", "\r", "Enter"),
)

private val AGENT_QUICK_KEY_ROWS: List<List<AgentQuickKey>> = AGENT_WEB_QUICK_KEY_ROWS + listOf(AGENT_ANDROID_QUICK_KEY_ROW)

/**
 * Chat-embedded agent PTY view, the Android twin of the web
 * `AgentTerminalView`: status strip, shared [TerminalGrid] cell rendering with
 * auto-scroll, an IME/hardware-key typing target, and the web quick-key rows
 * (input is interactive — the panel is NOT read-only). Composition drives the
 * subscription lifecycle: entering composition subscribes, leaving
 * unsubscribes (the hub idles the CLI when the last viewer goes), exactly like
 * the web `visible` effect.
 */
@Composable
internal fun AgentTerminalPanel(
    viewModel: AgentTerminalViewModel,
    onHide: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.uiState.collectAsState()

    // Web visible-effect: (re)entry resubscribes + repaints; leaving (hidden
    // or unmounted) unsubscribes so the CLI can stop streaming. onDispose also
    // covers screen destroy and session switch (holder close() is the final
    // belt-and-braces stop).
    DisposableEffect(viewModel) {
        viewModel.setVisible(true)
        onDispose { viewModel.setVisible(false) }
    }

    Column(modifier = modifier.fillMaxSize()) {
        AgentTerminalStrip(state = state, onHide = onHide)
        when (state.gate) {
            AgentTerminalGate.LOADING -> GateBody(text = stringResource(R.string.agent_terminal_gate_loading))
            AgentTerminalGate.NOT_PTY -> GateBody(text = stringResource(R.string.agent_terminal_gate_not_pty))
            AgentTerminalGate.INACTIVE -> GateBody(text = stringResource(R.string.agent_terminal_gate_inactive))
            AgentTerminalGate.OK -> {
                val status = state.status
                if (status is TerminalStatus.Error) {
                    AgentTerminalErrorBanner(message = status.message, onRetry = viewModel::retry)
                }
                TerminalGrid(
                    // Synthesized slice-B state: the grid is a pure function of
                    // the snapshot + font (web hardcodes fontSize 13).
                    state = TerminalUiState(
                        snapshot = state.snapshot,
                        fontSizeSp = viewModel.fontSizeSp,
                    ),
                    onGridMeasured = viewModel::onGridMeasured,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                )
                AgentTerminalInput(
                    // Web QuickKeyRows: disabled unless the socket is connected.
                    enabled = status == TerminalStatus.Connected,
                    // Holder-scoped: survives the panel leaving this `when`
                    // branch on Hide (see AgentTerminalViewModel.typeField).
                    typeState = viewModel.typeField,
                    onSend = viewModel::sendInput,
                )
            }
        }
    }
}

// ------------------------------------------------------------------- strip --

@Composable
private fun AgentTerminalStrip(state: AgentTerminalUiState, onHide: () -> Unit) {
    val status = state.status
    // Status dot colors mirror the web indicator through the app's semantic
    // tokens: presence green (shared with the terminal screen), amber while
    // connecting (`hapi.warning`), `colorScheme.error`, the hint color when idle.
    val (color, text) = when {
        status == TerminalStatus.Connected && state.subscribed ->
            TerminalConnectedColor to stringResource(R.string.agent_terminal_status_connected)
        status == TerminalStatus.Connecting ->
            MaterialTheme.hapi.warning to stringResource(R.string.agent_terminal_status_connecting)
        status is TerminalStatus.Error ->
            MaterialTheme.colorScheme.error to stringResource(R.string.agent_terminal_status_error, status.message)
        else ->
            // Socket idle / not subscribed: the viewer is NOT attached to the
            // PTY stream (the required idle indication — web has no such state
            // because an unsubscribed panel is display:none).
            MaterialTheme.hapi.textSecondary to stringResource(R.string.agent_terminal_status_idle)
    }
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.hapi.textSecondary,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 16.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(10.dp)
                    .background(color, CircleShape),
            )
            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 10.dp),
            )
            TextButton(onClick = onHide) { Text(stringResource(R.string.agent_terminal_hide)) }
        }
    }
}

/** Gate refusal / still-loading body: the reason instead of a silent blank. */
@Composable
private fun GateBody(text: String, modifier: Modifier = Modifier) {
    Box(modifier = modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 24.dp),
        )
    }
}

@Composable
private fun AgentTerminalErrorBanner(message: String, onRetry: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = message,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 16.dp, top = 8.dp, bottom = 8.dp),
            )
            TextButton(onClick = onRetry) { Text(stringResource(R.string.terminal_retry)) }
        }
    }
}

// -------------------------------------------------------------- input area --

/**
 * The agent panel's input surface: the IME/hardware-key typing target (shared
 * with the terminal screen's Direct mode — on Android the grid itself cannot
 * take focus, so this field is the xterm the web panel has natively) above the
 * web `QuickKeyRows` + `useQuickKeyInput`. Sticky Ctrl/Alt (toggling one
 * clears the other) are shared by every surface and consumed by the first
 * real send.
 *
 * [typeState] comes from the ViewModel (holder-scoped), not `rememberSaveable`:
 * the panel is one branch of ChatScreen's `when`, so a branch-local state is
 * discarded on Hide while the hub has the CLI repaint the same line on re-show
 * — the grid then showed text the field no longer held, and the soft
 * keyboard's Backspace (a text edit on an empty field) could not delete it.
 */
@Composable
private fun AgentTerminalInput(
    enabled: Boolean,
    typeState: TerminalTypeFieldState,
    onSend: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    // Sticky Ctrl/Alt (panel-local; leaving the panel resets them, like the
    // web component unmounting its modifier state).
    var ctrlActive by remember { mutableStateOf(false) }
    var altActive by remember { mutableStateOf(false) }

    fun resetModifiers() {
        ctrlActive = false
        altActive = false
    }

    /** Dispatch shared by the typing field and quick keys: apply the sticky
     * modifiers, send, consume them. [typed] marks bytes that came out of the
     * typing field, whose own edit already updated the retained buffer. */
    fun dispatch(sequence: String, typed: Boolean = false) {
        if (!enabled || sequence.isEmpty()) return
        val modifierState = ModifierState(ctrl = ctrlActive, alt = altActive)
        val modified = applyModifierState(sequence, modifierState)
        onSend(modified)
        if (shouldResetModifiers(sequence, modifierState)) resetModifiers()
        typeState.syncAfterDispatch(modified, typed = typed)
    }

    val rowLabel = stringResource(R.string.agent_terminal_quick_keys)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .semantics { contentDescription = rowLabel },
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        TerminalTypeField(
            state = typeState,
            dispatch = { dispatch(it, typed = true) },
            enabled = enabled,
            label = stringResource(R.string.terminal_direct_type_input),
            placeholder = stringResource(R.string.terminal_direct_type_placeholder),
            // The agent PTY is the session's one long-lived TUI: the viewer's
            // socket dropping (status leaves Connected) does not touch its
            // input line, so the retained text still is what the PTY holds
            // and must survive the reconnect. The PTY is only gone when the
            // gate drops, and the ViewModel resets the line there.
            resetWhenDisabled = false,
        )
        AGENT_QUICK_KEY_ROWS.forEach { row ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                row.forEach { key ->
                    val sticky = key.modifier
                    val active = (sticky == MODIFIER_CTRL && ctrlActive) ||
                        (sticky == MODIFIER_ALT && altActive)
                    if (sticky != null) {
                        ModifierKeyButton(
                            label = key.label,
                            enabled = enabled,
                            active = active,
                            onToggle = {
                                // Web toggleModifier: enabling one clears the other.
                                if (sticky == MODIFIER_CTRL) {
                                    ctrlActive = !ctrlActive
                                    altActive = false
                                } else {
                                    altActive = !altActive
                                    ctrlActive = false
                                }
                            },
                            description = key.description,
                            // weight lives here: the button itself is not in RowScope.
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        SequenceKeyButton(
                            label = key.label,
                            enabled = enabled,
                            onSend = { dispatch(key.sequence.orEmpty()) },
                            onLongPress = key.longPress?.second?.let { alternate -> { dispatch(alternate) } },
                            description = if (key.longPress != null) {
                                stringResource(
                                    R.string.agent_terminal_long_press_format,
                                    key.description,
                                    key.longPress.first,
                                )
                            } else {
                                key.description
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

/** Sticky modifier toggle: filled while active (web aria-pressed styling). */
@Composable
private fun ModifierKeyButton(
    label: String,
    enabled: Boolean,
    active: Boolean,
    onToggle: () -> Unit,
    description: String,
    modifier: Modifier = Modifier,
) {
    Button(
        onClick = onToggle,
        enabled = enabled,
        modifier = modifier
            .heightIn(min = 36.dp)
            .semantics { contentDescription = description },
        colors = if (active) {
            ButtonDefaults.buttonColors()
        } else {
            ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                contentColor = MaterialTheme.colorScheme.onSurface,
            )
        },
    ) {
        Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/**
 * Sequence key with an optional long-press alternate (web popup keys: tap `/`
 * sends `/`, long-press sends `?`). combinedClickable — not Button+pointerInput
 * — so a long press never double-fires the tap action.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SequenceKeyButton(
    label: String,
    enabled: Boolean,
    onSend: () -> Unit,
    onLongPress: (() -> Unit)?,
    description: String,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = MaterialTheme.shapes.extraSmall,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        modifier = modifier
            .heightIn(min = 36.dp)
            .semantics { contentDescription = description }
            // Web disabled styling (opacity-50) for the non-button key flavor.
            .alpha(if (enabled) 1f else 0.5f)
            .combinedClickable(
                enabled = enabled,
                onClick = onSend,
                onLongClick = onLongPress,
            ),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(horizontal = 4.dp)) {
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
