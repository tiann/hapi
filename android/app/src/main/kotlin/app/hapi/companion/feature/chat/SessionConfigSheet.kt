package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.modelUnavailableReason
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.ui.components.ChatActionButton
import app.hapi.companion.ui.components.ChatActionProminence
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.catalog.CodexCollaborationMode
import app.hapi.protocol.catalog.CopilotAgentMode
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiTextField
import java.util.Locale
import app.hapi.companion.feature.settings.ModelCatalogModelRow
import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch


/**
 * Session config sheet (B-M3b + slice C): permission mode / model / effort /
 * fast mode (codex service tier) / cursor variant sections, catalog-driven per
 * flavor. Pickers apply optimistically through the ViewModel
 * ([ChatViewModel.setPermissionMode] & co.); a flavor without a known catalog
 * simply hides that section (web parity).
 *
 * P7c: a centred dialog (was a bottom sheet). This is the one surface here
 * that can run long — five sections of rows — and the dialog's body is the
 * height cap that keeps it reachable: three quarters of the window at most,
 * scrolled inside, with the title row and ✕ of the sheet kept as the content
 * draws them. The sheet's own bottom sheet chrome — a 16dp top radius and a
 * scrim that stops at the status bar — is what the app is retiring.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionConfigSheet(
    config: SessionConfigUi,
    contextUsage: ContextUsageIndicator?,
    onDismiss: () -> Unit,
    onSetPermissionMode: (PermissionMode) -> Unit,
    onSetModel: (String?) -> Unit,
    onSetEffort: (String?) -> Unit,
    onLoadModelOptions: () -> Unit,
    onSetServiceTier: (String) -> Unit = {},
    /** Terminal→remote hand-over (web `onSwitchToRemote`); null ⇒ no button (tests / previews). */
    onSwitchToRemote: (() -> Unit)? = null,
    /**
     * Web `onShowMoreModels`: the way from the model rows into the hub's
     * model catalog ("Show more models…", the list's last row) for the hub
     * owner; null ⇒ no row. The sheet gives way to it (web closes its
     * settings on the tap), so the screen closes this sheet first.
     */
    onShowMoreModels: (() -> Unit)? = null,
    /** Pi's pick (web `handleModelChange({provider, modelId})`): the pair the runner resolves. */
    onSetPiModel: (provider: String, modelId: String) -> Unit = { _, _ -> },
    /** Codex collaboration mode (web `onCollaborationModeChange`). */
    onSetCollaborationMode: (CodexCollaborationMode) -> Unit = {},
    /** Copilot agent mode (web `onCopilotAgentModeChange`). */
    onSetCopilotAgentMode: (CopilotAgentMode) -> Unit = {},
) {
    // Re-run on flavor change: a reopened session of another flavor must fetch
    // its own catalogs ([ChatViewModel.loadModelOptions] dedupes per flavor).
    LaunchedEffect(config.flavor) { onLoadModelOptions() }

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        showCloseButton = false,
        content = {
            SessionConfigSheetContent(
                config = config,
                contextUsage = contextUsage,
                onSetPermissionMode = onSetPermissionMode,
                onSetModel = onSetModel,
                onSetEffort = onSetEffort,
                onSetServiceTier = onSetServiceTier,
                onSwitchToRemote = onSwitchToRemote,
                onShowMoreModels = onShowMoreModels,
                onSetPiModel = onSetPiModel,
                onSetCollaborationMode = onSetCollaborationMode,
                onSetCopilotAgentMode = onSetCopilotAgentMode,
            )
        },
    )
}

@Composable
internal fun SessionConfigSheetContent(
    config: SessionConfigUi,
    onSetPermissionMode: (PermissionMode) -> Unit,
    onSetModel: (String?) -> Unit,
    onSetEffort: (String?) -> Unit,
    onSetServiceTier: (String) -> Unit = {},
    contextUsage: ContextUsageIndicator? = null,
    /** Terminal→remote hand-over (web `onSwitchToRemote`); null ⇒ no button (tests / previews). */
    onSwitchToRemote: (() -> Unit)? = null,
    /** Web `onShowMoreModels`; null ⇒ no "Show more models…" row. */
    onShowMoreModels: (() -> Unit)? = null,
    /** Pi's pick, the provider and the model together (web `handleModelChange`). */
    onSetPiModel: (provider: String, modelId: String) -> Unit = { _, _ -> },
    /** Codex collaboration mode (web `onCollaborationModeChange`). */
    onSetCollaborationMode: (CodexCollaborationMode) -> Unit = {},
    /** Copilot agent mode (web `onCopilotAgentModeChange`). */
    onSetCopilotAgentMode: (CopilotAgentMode) -> Unit = {},
) {
    val context = LocalContext.current
    // The dialog's body owns the scroll (P7c): the sections run long enough to
    // need one, and two nested scrolls would leave the outer one dead.
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!config.active) {
            Notice(stringResource(R.string.chat_config_offline_note))
        } else if (config.controlledByUser) {
            Notice(stringResource(R.string.chat_config_terminal_note))
        }

        // The terminal note's answer (web: the composer's switch button,
        // `showSwitchButton = Boolean(controlledByUser && onSwitchToRemote)` —
        // ComposerButtons.tsx renders it as `composer.switchRemote`). It waits
        // while its request is out, and goes with the note once the hub has
        // the session back under remote control; an ordinary session never
        // sees it.
        if (config.controlledByUser && onSwitchToRemote != null) {
            ChatActionButton(
                onClick = onSwitchToRemote,
                // Unconfirmed holds it too: a POST on the stale word would be
                // read by the CLI as the opposite switch.
                enabled = !config.switchRemotePending && !config.switchRemoteUnconfirmed,
                prominence = ChatActionProminence.Primary,
                modifier = Modifier.fillMaxWidth().testTag("chat-config-switch-remote"),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (config.switchRemotePending) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.onPrimary,
                        )
                    }
                    Text(stringResource(R.string.chat_config_switch_remote))
                }
            }
            val switchRefusal = config.switchRemoteRefusal
            when {
                // The ack came but the landing did not: not a failure — nothing
                // may be asked again on the stale word, only waited on.
                config.switchRemoteUnconfirmed -> Text(
                    text = stringResource(R.string.chat_config_switch_unconfirmed),
                    color = MaterialTheme.hapi.hint,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                // What the last hand-over was refused with, said under the
                // button for as long as the sheet is open (the toast says it
                // once, as for every change not confirmed; the button is the
                // retry, and it is back — a failure clears the latch at once).
                switchRefusal != null -> Text(
                    text = switchRefusal.words(),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }
        }

        // Context remaining lives here rather than in a strip above the
        // composer, which cost a transcript line on every screen.
        if (contextUsage != null) {
            SectionTitle(stringResource(R.string.chat_config_context))
            ContextUsageChip(indicator = contextUsage, modifier = Modifier.padding(vertical = 6.dp))
        }

        // Web parity: the permission section disappears only when the switch
        // callback is withheld — copilot sessions under local terminal
        // control (SessionChat.tsx:2159-2163 hides it via
        // HappyComposer.tsx:1595). Inactive sessions keep switching: web
        // passes `allowSendWhenInactive` unconditionally (SessionChat.tsx:
        // 2140) and the send path auto-resumes, so the offline notice above
        // stays informational only.
        val permissionSwitchWithheld = config.flavor == "copilot" && config.controlledByUser
        if (config.permissionModes.isNotEmpty() && !permissionSwitchWithheld) {
            SectionTitle(stringResource(R.string.chat_config_permission_mode))
            config.permissionModes.forEach { mode ->
                OptionRow(
                    label = mode.label,
                    selected = mode.wireId == (config.permissionMode ?: "default"),
                    tone = mode.tone,
                    onClick = { onSetPermissionMode(mode) },
                )
            }
        }

        val modelOptions = config.modelOptions
        if (modelOptions != null || config.modelOptionsLoading) {
            SectionTitle(stringResource(R.string.chat_config_model))
            if (config.modelOptionsLoading) {
                Row(
                    modifier = Modifier.padding(vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    Text(
                        text = stringResource(R.string.chat_config_loading_models),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(start = 8.dp),
                    )
                }
            } else if (modelOptions.isNullOrEmpty()) {
                Text(
                    text = stringResource(R.string.chat_config_models_unavailable),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.hapi.hint,
                )
            } else {
                val currentModel = normalizedCurrentModel(config)
                // A list the hub's catalog answered marks the session's row itself; any other list is compared by value.
                val listMarksCurrent = modelOptions.any { it.isCurrent }
                // Each gateway's rows under its name; a long list gets a filter and folds its gateways; a gateway
                // that cannot be reached is folded to its name, saying why (web `HappyComposer`'s model menu).
                ModelPickerRows(
                    options = modelOptions,
                    isSelected = { option -> if (listMarksCurrent) option.isCurrent else option.value == currentModel },
                    pickEnabled = { option -> option.enabled && config.modelChangeEnabled },
                    // Why a row the machine cannot use is greyed out, in the page's words.
                    disabledReason = { option -> modelUnavailableReason(context, option.unavailableReason) },
                    onPick = { option ->
                        // Pi's rows carry the provider that sits beside them as their
                        // heading ([CatalogOption.sourceId]): the pick posts the pair,
                        // since a bare id cannot be resolved by the runner.
                        val provider = option.sourceId
                        val modelId = option.value
                        if (config.flavor == "pi" && provider != null && modelId != null) {
                            onSetPiModel(provider, modelId)
                        } else {
                            onSetModel(modelId)
                        }
                    },
                    gatewayReason = { code -> modelUnavailableReason(context, code) },
                )
                // Web: the list's last row, over a hairline, in the link colour —
                // the hub owner's way into the model catalog.
                if (config.showMoreModels && onShowMoreModels != null) {
                    ShowMoreModelsRow(onClick = onShowMoreModels)
                }
            }
        }

        val variantOptions = config.variantOptions
        if (!variantOptions.isNullOrEmpty()) {
            SectionTitle(stringResource(R.string.chat_config_variant))
            val selectedVariant = SessionConfigSections.cursorVariantSelected(config.model, variantOptions)
            variantOptions.forEach { option ->
                OptionRow(
                    label = option.label,
                    selected = option.value == selectedVariant,
                    onClick = { onSetModel(option.value) },
                )
            }
        }

        val effortOptions = config.effortOptions
        if (effortOptions != null) {
            val reasoningFlavor = config.flavor == "codex" ||
                config.flavor == "opencode" ||
                config.flavor == "dsh"
            SectionTitle(
                stringResource(
                    if (reasoningFlavor) R.string.chat_config_reasoning_effort else R.string.chat_config_effort,
                ),
            )
            val currentEffort = normalizedCurrentEffort(config)
            // Pi only: tapping the selected level toggles it off (posts null);
            // other flavors re-post the same value (web parity).
            val piToggleOff = config.flavor == "pi"
            effortOptions.forEach { option ->
                OptionRow(
                    label = option.label,
                    selected = option.value == currentEffort,
                    onClick = {
                        if (piToggleOff && option.value != null && option.value == currentEffort) {
                            onSetEffort(null)
                        } else {
                            onSetEffort(option.value)
                        }
                    },
                )
            }
        }

        if (config.fastModeAvailable) {
            SectionTitle(stringResource(R.string.chat_config_fast_mode))
            val displayedTier = SessionConfigSections.displayedServiceTier(config.serviceTier)
            OptionRow(
                label = stringResource(R.string.chat_config_fast_mode_standard),
                selected = displayedTier == "standard",
                onClick = { onSetServiceTier("standard") },
            )
            OptionRow(
                label = stringResource(R.string.chat_config_fast_mode_fast),
                selected = displayedTier == "fast",
                onClick = { onSetServiceTier("fast") },
            )
        }

        // Web `showCollaborationSettings` / `showCopilotAgentModeSettings`: the
        // rows exist for one flavor each, and only while the session is running
        // and not driven from a local terminal (SessionChat.tsx:3158-3170
        // withholds the callback otherwise, and a withheld callback hides the
        // section — a POST would be refused 409).
        val modesWritable = config.active && !config.controlledByUser
        if (modesWritable && config.flavor == "codex") {
            SectionTitle(stringResource(R.string.chat_config_collaboration_mode))
            val current = CodexCollaborationMode.fromWireId(config.collaborationMode) ?: CodexCollaborationMode.Default
            CodexCollaborationMode.entries.forEach { mode ->
                OptionRow(
                    label = mode.label,
                    selected = mode == current,
                    onClick = { onSetCollaborationMode(mode) },
                    modifier = Modifier.testTag("chat-config-collaboration-${mode.wireId}"),
                )
            }
        }
        if (modesWritable && config.flavor == "copilot") {
            SectionTitle(stringResource(R.string.chat_config_copilot_agent_mode))
            val current = CopilotAgentMode.normalize(config.copilotAgentMode)
            CopilotAgentMode.entries.forEach { mode ->
                OptionRow(
                    label = mode.label,
                    selected = mode == current,
                    onClick = { onSetCopilotAgentMode(mode) },
                    modifier = Modifier.testTag("chat-config-agent-mode-${mode.wireId}"),
                )
            }
        }
    }
}

/** Claude models normalize `auto`/`default` to the null Default row. */
private fun normalizedCurrentModel(config: SessionConfigUi): String? =
    if (config.flavor == "claude") ModelCatalog.normalizeClaudeModel(config.model) else config.model

private fun normalizedCurrentEffort(config: SessionConfigUi): String? =
    if (config.flavor == "claude") ModelCatalog.normalizeClaudeEffort(config.effort) else config.effort

@Composable
private fun SectionTitle(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(top = 10.dp, bottom = 2.dp),
    )
}

/**
 * Web `isMoreRow`: `sticky bottom-0 border-t px-3 py-2 text-sm`, its label
 * in the link colour, no radio — a way onward, not a pick.
 */
@Composable
internal fun ShowMoreModelsRow(onClick: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier.fillMaxWidth().testTag("chat-config-show-more-models")) {
        HorizontalDivider(color = tokens.divider)
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = onClick)
                .padding(vertical = 10.dp),
        ) {
            Text(
                text = stringResource(R.string.chat_config_show_more_models),
                style = MaterialTheme.typography.bodyMedium,
                color = tokens.link,
            )
        }
    }
}

@Composable
private fun Notice(text: String) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = MaterialTheme.shapes.small,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(8.dp),
        )
    }
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun SessionConfigSheetPreview() {
    HapiTheme {
        Surface {
            SessionConfigSheetContent(
                config = SessionConfigUi(
                    flavor = "claude",
                    active = true,
                    controlledByUser = false,
                    permissionMode = "acceptEdits",
                    permissionModes = PermissionModes.forFlavor("claude"),
                    model = "opus",
                    modelOptions = ModelCatalog.claudeModelOptions("opus"),
                    modelOptionsLoading = false,
                    effort = "high",
                    effortOptions = ModelCatalog.claudeEffortOptions("high"),
                ),
                onSetPermissionMode = {},
                onSetModel = {},
                onSetEffort = {},
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun SessionConfigSheetCodexFastPreview() {
    HapiTheme {
        Surface {
            SessionConfigSheetContent(
                config = SessionConfigUi(
                    flavor = "codex",
                    active = true,
                    controlledByUser = false,
                    permissionMode = "default",
                    permissionModes = PermissionModes.forFlavor("codex"),
                    model = "gpt-5.3-codex",
                    modelOptions = emptyList(),
                    modelOptionsLoading = false,
                    effort = "high",
                    effortOptions = SessionConfigSections.codexReasoningEffortOptions("high", listOf("low", "medium", "high")),
                    serviceTier = "priority",
                    fastModeAvailable = true,
                ),
                onSetPermissionMode = {},
                onSetModel = {},
                onSetEffort = {},
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun SessionConfigSheetCodexLoadingPreview() {
    HapiTheme {
        Surface {
            SessionConfigSheetContent(
                config = SessionConfigUi(
                    flavor = "codex",
                    active = true,
                    controlledByUser = false,
                    permissionMode = "read-only",
                    permissionModes = PermissionModes.forFlavor("codex"),
                    model = null,
                    modelOptions = emptyList<CatalogOption>(),
                    modelOptionsLoading = true,
                    effort = null,
                    effortOptions = null,
                ),
                onSetPermissionMode = {},
                onSetModel = {},
                onSetEffort = {},
            )
        }
    }
}

// ---------------------------------------------- the catalog, in the chat --

/**
 * One gateway of the hub's model catalog, with the models of [agent] it
 * carries — the web `ModelCatalogList`'s groups under its `agentFilter`
 * (`ModelCatalogDialog.tsx` passes the session's flavor, so a Claude
 * conversation ticks Claude rows and never DSH's).
 */
data class SessionCatalogGatewayUi(
    val id: String,
    val name: String,
    val models: List<ModelCatalogModel>,
)

/** What the in-chat catalog dialog has in hand. */
data class SessionCatalogUi(
    val loading: Boolean = true,
    /** The catalog could not be read, in the hub's words or this app's when it said nothing. */
    val error: String? = null,
    /** A tick did not save; the row it was on stays as the hub last answered. */
    val saveError: String? = null,
    val gateways: List<SessionCatalogGatewayUi> = emptyList(),
    /** A write is in flight: every tick waits (web `disabled={working}`). */
    val working: Boolean = false,
    /** The hub owner alone writes the catalog; anyone else reads it. */
    val canEdit: Boolean = true,
) {
    val total: Int get() = gateways.sumOf { it.models.size }
    val shown: Int get() = gateways.sumOf { gateway -> gateway.models.count { it.shownInPicker } }
    val isEmpty: Boolean get() = gateways.isEmpty()
}

/**
 * The hub's catalog as rows for [agent]: each gateway that has a model the
 * agent can use, in the catalog's own order, with only those models (web
 * `ModelCatalogList`'s `groups` under `agentFilter`). Pure, so the filter is
 * the same one the dialog and its tests read.
 */
fun sessionCatalogGateways(
    status: ModelCatalogStatusResponse?,
    agent: String?,
): List<SessionCatalogGatewayUi> {
    val catalog = status?.catalog ?: return emptyList()
    val bySource = catalog.models
        .filter { agent == null || it.agents.contains(agent) }
        .groupBy { it.sourceId }
    return catalog.sources.mapNotNull { source ->
        val models = bySource[source.id].orEmpty()
        if (models.isEmpty()) null else SessionCatalogGatewayUi(source.id, source.name, models)
    }
}

/**
 * The in-conversation tick list — the native twin of
 * `web/src/components/AssistantChat/ModelCatalogDialog.tsx`, opened from the
 * model rows' "Show more models…" row instead of leaving for the settings
 * page: a tick writes the hub's catalog and the picker is asked for its rows
 * again, so a model can be switched to without leaving the conversation
 * (2026-12-11, P6r).
 *
 * The rows are the settings page's own ([ModelCatalogModelRow]) — the same
 * checkbox, name and model id — without the rename/delete links a
 * conversation has no business offering (the web's `compact`).
 */
class SessionCatalogDialogState(
    private val api: ModelCatalogApi,
    private val scope: CoroutineScope,
    /** The session's flavor: the only agent's rows this dialog lists (web `agentFilter`). */
    private val agent: String?,
    canEdit: Boolean,
    /** A tick landed: the picker's list is asked for again (web: the mutations invalidate its queries). */
    private val onChanged: () -> Unit = {},
) {
    private val mutableState = MutableStateFlow(SessionCatalogUi(canEdit = canEdit))

    val state: StateFlow<SessionCatalogUi> = mutableState.asStateFlow()

    fun load() {
        scope.launch { loadNow() }
    }

    suspend fun loadNow() {
        mutableState.update { it.copy(loading = true, error = null) }
        try {
            val status = api.getModelCatalog()
            mutableState.update {
                it.copy(loading = false, error = null, gateways = sessionCatalogGateways(status, agent))
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (thrown: Exception) {
            mutableState.update {
                it.copy(loading = false, error = thrown.message?.takeIf { message -> message.isNotBlank() } ?: "")
            }
        }
    }

    /** Ticks or unticks one model; a reader without the right, or a write already out, does nothing. */
    fun toggle(modelId: String, shown: Boolean) {
        val current = mutableState.value
        if (!current.canEdit || current.working) return
        scope.launch { toggleNow(modelId, shown) }
    }

    /** Returns whether the hub took the change. */
    suspend fun toggleNow(modelId: String, shown: Boolean): Boolean {
        val current = mutableState.value
        if (!current.canEdit || current.working) return false
        mutableState.update { it.copy(working = true, saveError = null) }
        return try {
            val status = api.setModelCatalogModelsShown(
                SetModelCatalogModelsShownRequest(ids = listOf(modelId), shown = shown),
            )
            mutableState.update {
                it.copy(working = false, gateways = sessionCatalogGateways(status, agent), error = null)
            }
            onChanged()
            true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (thrown: Exception) {
            mutableState.update {
                it.copy(
                    working = false,
                    saveError = thrown.message?.takeIf { message -> message.isNotBlank() } ?: "",
                )
            }
            false
        }
    }
}

/**
 * The dialog itself: the title and the one line that says what a tick does,
 * then the gateways with their rows, then the way out.
 */
@Composable
fun SessionCatalogDialog(
    api: ModelCatalogApi,
    /** The session's flavor (`claude` / `dsh`): the rows it can use, as the web's `agentFilter`. */
    agent: String?,
    /** The hub owner's right to write; false shows the list read-only. */
    canEdit: Boolean,
    onDismiss: () -> Unit,
    /** A tick was saved: the session's picker is asked for its rows again. */
    onCatalogChanged: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val holder = remember(api, agent, canEdit) {
        SessionCatalogDialogState(api, scope, agent, canEdit, onCatalogChanged)
    }
    val state by holder.state.collectAsState()
    LaunchedEffect(holder) { holder.loadNow() }
    var filter by remember { mutableStateOf("") }
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_catalog_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = stringResource(R.string.chat_catalog_description),
                    style = MaterialTheme.typography.bodySmall,
                    color = hint,
                )
                if (!state.canEdit) {
                    // Only the hub owner writes the list; everyone else reads it (web: the row is not offered at all).
                    Text(
                        text = stringResource(R.string.chat_catalog_read_only),
                        style = MaterialTheme.typography.bodySmall,
                        color = hint,
                        modifier = Modifier.testTag("chat-catalog-read-only"),
                    )
                }
            }
        },
        content = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState())
                    .testTag("chat-catalog-dialog"),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when {
                    state.loading -> Text(
                        text = stringResource(R.string.chat_catalog_loading),
                        style = MaterialTheme.typography.bodyMedium,
                        color = hint,
                        modifier = Modifier.padding(vertical = 8.dp),
                    )
                    state.error != null -> Text(
                        text = state.error!!.ifEmpty { stringResource(R.string.settings_models_load_failed) },
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                    state.isEmpty -> Text(
                        text = stringResource(R.string.chat_catalog_empty),
                        style = MaterialTheme.typography.bodyMedium,
                        color = hint,
                        modifier = Modifier.padding(vertical = 8.dp),
                    )
                    else -> {
                        HapiTextField(
                            value = filter,
                            onValueChange = { filter = it },
                            placeholder = stringResource(R.string.chat_catalog_search),
                            label = stringResource(R.string.chat_catalog_search),
                            onDone = {},
                            onEscape = { filter = "" },
                            tag = "chat-catalog-filter",
                            enabled = !state.working,
                        )
                        state.saveError?.let { failure ->
                            Text(
                                text = failure.ifEmpty { stringResource(R.string.chat_catalog_save_failed) },
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                                modifier = Modifier.testTag("chat-catalog-save-error"),
                            )
                        }
                        val query = filter.trim().lowercase(Locale.ROOT)
                        val gateways = if (query.isEmpty()) {
                            state.gateways
                        } else {
                            state.gateways.mapNotNull { gateway ->
                                val models = gateway.models.filter { model ->
                                    model.model.lowercase(Locale.ROOT).contains(query) ||
                                        (model.name?.lowercase(Locale.ROOT)?.contains(query) == true)
                                }
                                if (models.isEmpty()) null else gateway.copy(models = models)
                            }
                        }
                        if (gateways.isEmpty()) {
                            Text(
                                text = stringResource(R.string.chat_catalog_no_match),
                                style = MaterialTheme.typography.bodyMedium,
                                color = hint,
                            )
                        }
                        gateways.forEach { gateway ->
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = gateway.name,
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.SemiBold,
                                        color = tokens.fg,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(
                                        text = stringResource(
                                            R.string.chat_catalog_shown_count,
                                            gateway.models.count { it.shownInPicker },
                                            gateway.models.size,
                                        ),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = hint,
                                    )
                                }
                                gateway.models.forEach { model ->
                                    ModelCatalogModelRow(
                                        model = model,
                                        busy = state.working || !state.canEdit,
                                        onToggle = { shown -> holder.toggle(model.id, shown) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.dialog_close),
                onClick = onDismiss,
                modifier = Modifier.testTag("chat-catalog-close"),
            )
        },
    )
}
