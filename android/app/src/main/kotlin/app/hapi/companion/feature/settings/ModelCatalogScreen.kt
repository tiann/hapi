package app.hapi.companion.feature.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.ModelCallAuditRow
import app.hapi.protocol.wire.ModelCatalogGroupView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.ModelCatalogUiKind
import app.hapi.protocol.wire.classifyModelCatalogState
import app.hapi.protocol.wire.modelCatalogCallTone
import app.hapi.protocol.wire.modelCatalogMachinesNotReady
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

@Composable
fun SettingsModelsScreen(
    viewModel: ModelCatalogViewModel,
    onBack: () -> Unit,
) {
    val state by viewModel.state.collectAsState()

    LaunchedEffect(state.selectedCallsMachineId) {
        val id = state.selectedCallsMachineId ?: return@LaunchedEffect
        if (id !in state.callsByMachine) viewModel.loadCalls(id)
    }

    SettingsModelsContent(
        state = state,
        onBack = onBack,
        onRetry = { viewModel.refresh(initial = false) },
        onToggleModelShown = viewModel::toggleModelShown,
        onToggleManyShown = viewModel::toggleManyShown,
        onRenameSource = viewModel::renameSource,
        onSetSourceAddress = viewModel::setSourceAddress,
        onSetSourceFastModel = viewModel::setSourceFastModel,
        onSetSourceContext1m = viewModel::setSourceContext1m,
        onDiscoverSource = viewModel::discoverSource,
        onDeleteSource = viewModel::deleteSource,
        onAddModel = viewModel::addModel,
        onRenameModel = viewModel::renameModel,
        onDeleteModel = viewModel::deleteModel,
        onRecollectMachine = viewModel::recollectMachine,
        onRecollectAll = viewModel::recollectAll,
        onProbeMachine = viewModel::probeMachine,
        onForgetMachine = viewModel::forgetMachine,
        onAcknowledgeUnreadable = viewModel::acknowledgeUnreadable,
        onDisableCatalog = viewModel::disableCatalog,
        onSelectCallsMachine = viewModel::selectCallsMachine,
        onRefreshCalls = viewModel::loadCalls,
    )
}

private sealed interface ModelsDeleteTarget {
    data class Source(val source: ModelCatalogSourceView) : ModelsDeleteTarget
    data class Model(val model: ModelCatalogModel) : ModelsDeleteTarget
}

private sealed interface SourceEditTarget {
    data class Rename(val source: ModelCatalogSourceView) : SourceEditTarget
    data class Address(val source: ModelCatalogSourceView) : SourceEditTarget
    data class FastModel(val source: ModelCatalogSourceView) : SourceEditTarget
    data class AddModel(val source: ModelCatalogSourceView) : SourceEditTarget
}

@Composable
internal fun SettingsModelsContent(
    state: ModelCatalogScreenState,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onToggleModelShown: (String, Boolean) -> Unit,
    onToggleManyShown: (List<String>, Boolean) -> Unit,
    onRenameSource: suspend (String, String) -> Unit,
    onSetSourceAddress: suspend (String, String) -> Unit,
    onSetSourceFastModel: suspend (String, String?) -> Unit,
    onSetSourceContext1m: (String, Boolean) -> Unit,
    onDiscoverSource: (String) -> Unit,
    onDeleteSource: suspend (String) -> Unit,
    onAddModel: suspend (String, String, String?) -> Unit,
    onRenameModel: suspend (String, String?) -> Unit,
    onDeleteModel: suspend (String) -> Unit,
    onRecollectMachine: (String) -> Unit,
    onRecollectAll: () -> Unit,
    onProbeMachine: (String) -> Unit,
    onForgetMachine: (String) -> Unit,
    onAcknowledgeUnreadable: () -> Unit,
    onDisableCatalog: suspend () -> Unit,
    onSelectCallsMachine: (String) -> Unit,
    onRefreshCalls: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()
    val status = state.status
    val uiKind = classifyModelCatalogState(status)
    val catalog = status?.catalog
    val machines = status?.machines.orEmpty()

    var filterText by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<ModelsDeleteTarget?>(null) }
    var sourceEditTarget by remember { mutableStateOf<SourceEditTarget?>(null) }
    var renameModelTarget by remember { mutableStateOf<ModelCatalogModel?>(null) }
    var disableConfirmOpen by remember { mutableStateOf(false) }

    SettingsPage(
        title = stringResource(R.string.settings_models_title),
        onBack = onBack,
        description = stringResource(R.string.settings_models_description),
        modifier = modifier,
    ) {
        status?.let { s ->
            val summary = buildStatusSummaryLine(s)
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (summary != null) {
                    Text(
                        text = summary,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.weight(1f).testTag("models-status-line"),
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                // The list is what the machines have: read them all again, here and now.
                if (s.catalog != null) {
                    HapiButton(
                        label = stringResource(
                            if (state.recollectingAll) R.string.settings_models_collecting_all else R.string.settings_models_collect_all,
                        ),
                        onClick = onRecollectAll,
                        enabled = !state.recollectingAll && state.machineBusy == null && !state.refreshing && !state.loading,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                        modifier = Modifier.testTag("models-collect-all"),
                    )
                }
            }
        }

        if (state.recollectAllError != null) {
            Text(
                text = state.recollectAllError.ifEmpty { stringResource(R.string.settings_models_collect_all_failed) },
                style = MaterialTheme.typography.bodySmall,
                color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                modifier = Modifier.testTag("models-collect-all-error"),
            )
        }

        if (state.loading) {
            SettingsSection(title = null) {
                Text(
                    text = stringResource(R.string.settings_models_loading),
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.padding(14.dp),
                )
            }
        }

        if (state.loadError != null) {
            SettingsSection(title = null) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = state.loadError.ifEmpty { stringResource(R.string.settings_models_load_failed) },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    )
                    HapiButton(
                        label = stringResource(R.string.bots_ledger_retry),
                        onClick = onRetry,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Secondary,
                    )
                }
            }
        }

        when (uiKind) {
            ModelCatalogUiKind.BROKEN -> {
                // Web `BROKEN_WORDS`: one pair of words per way the list is
                // broken — the migration that could not clear the old keys,
                // and a list that is the wrong shape and could not even be
                // set aside. A value with no words of its own yet keeps the
                // generic pair (forward compatibility).
                val (titleRes, bodyRes) = when (status?.broken) {
                    "migration-failed" ->
                        R.string.settings_models_broken_migration_title to R.string.settings_models_broken_migration_body
                    "unreadable-not-set-aside" ->
                        R.string.settings_models_broken_not_set_aside_title to R.string.settings_models_broken_not_set_aside_body
                    else ->
                        R.string.settings_models_broken_unreadable_title to R.string.settings_models_broken_unreadable_body
                }
                SettingsSection(title = null) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = stringResource(titleRes),
                            style = MaterialTheme.typography.bodyLarge,
                            fontWeight = FontWeight.Medium,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        )
                        Text(
                            text = stringResource(bodyRes),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                }
            }
            ModelCatalogUiKind.UNREADABLE -> {
                SettingsSection(title = null) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(stringResource(R.string.settings_models_unreadable_title), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg)
                        Text(stringResource(R.string.settings_models_unreadable_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                        HapiButton(
                            label = stringResource(R.string.settings_models_unreadable_ack),
                            onClick = onAcknowledgeUnreadable,
                            enabled = !state.mutationBusy,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                        )
                    }
                }
            }
            ModelCatalogUiKind.UNKNOWN -> {
                SettingsSection(title = null) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.settings_models_unknown_title), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg)
                        Text(stringResource(R.string.settings_models_unknown_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                    }
                }
            }
            ModelCatalogUiKind.OFF -> {
                SettingsSection(title = null) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.settings_models_off_title), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg)
                        Text(stringResource(R.string.settings_models_off_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                    }
                }
            }
            ModelCatalogUiKind.EMPTY -> {
                SettingsSection(title = null) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(stringResource(R.string.settings_models_empty_title), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg)
                        Text(stringResource(R.string.settings_models_empty_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                    }
                }
            }
            ModelCatalogUiKind.LIST -> if (catalog != null) {
                HapiTextField(
                    value = filterText,
                    onValueChange = { filterText = it },
                    placeholder = stringResource(R.string.settings_models_filter_placeholder),
                    label = stringResource(R.string.settings_models_filter_placeholder),
                    onDone = {},
                    onEscape = { filterText = "" },
                    tag = "models-filter",
                    enabled = true,
                )

                state.mutationError?.let { err ->
                    // The page's own words where it has them (a gateway given another's name), the hub's own
                    // sentence otherwise — and the page's generic failure only when the hub wrote none.
                    val words = when (err) {
                        is CatalogChangeErrorText.Words -> stringResource(err.res)
                        is CatalogChangeErrorText.Raw -> err.text.ifEmpty { stringResource(R.string.settings_models_save_failed) }
                    }
                    Text(
                        text = words,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        modifier = Modifier.testTag("models-mutation-error"),
                    )
                }

                val q = filterText.trim().lowercase(Locale.ROOT)
                // The gateways are part of the key: a model answers the filter through its gateway's name too, so a
                // rename has to re-run the filter (a remembered grouping would keep the old name's hits).
                val modelsBySource = remember(catalog.models, catalog.sources, q) {
                    modelCatalogModelsBySource(catalog.models, catalog.sources, q)
                }
                val allBySource = remember(catalog.models) { catalog.models.groupBy { it.sourceId } }
                // A gateway folded by the operator (web `collapsed`); a search opens every one of them, so a hit never
                // hides behind a folded heading.
                var foldedSourceIds by remember { mutableStateOf(emptySet<String>()) }
                val sections = remember(catalog.sources, machines) { catalogMachineSections(catalog.sources, machines) }
                val sourcesById = remember(catalog.sources) { catalog.sources.associateBy { it.id } }

                // The chips of a model are per machine, in the page's order: which machine can reach this gateway,
                // which cannot (and why), which was never asked (web `chipForMachine`).
                val chipsOf: (ModelCatalogModel) -> List<ModelCatalogChip> = { model -> modelCatalogChips(machines, model) }

                val card: @Composable (ModelCatalogSourceView, CatalogCardPlacement?) -> Unit = { source, placement ->
                    val sourceModels = modelsBySource[source.id].orEmpty()
                    CatalogGatewayCard(
                        source = source,
                        models = sourceModels,
                        allModels = allBySource[source.id].orEmpty(),
                        placement = placement,
                        machines = machines,
                        busy = state.mutationBusy,
                        discovering = state.discoveringSourceId == source.id,
                        folded = q.isEmpty() && source.id in foldedSourceIds,
                        onToggleFold = {
                            foldedSourceIds = if (source.id in foldedSourceIds) foldedSourceIds - source.id
                            else foldedSourceIds + source.id
                        },
                        onRenameSource = { sourceEditTarget = SourceEditTarget.Rename(source) },
                        onEditAddress = { sourceEditTarget = SourceEditTarget.Address(source) },
                        onEditFastModel = { sourceEditTarget = SourceEditTarget.FastModel(source) },
                        onToggleContext1m = { onSetSourceContext1m(source.id, it) },
                        onDiscover = { onDiscoverSource(source.id) },
                        onAddModel = { sourceEditTarget = SourceEditTarget.AddModel(source) },
                        onDeleteSource = { deleteTarget = ModelsDeleteTarget.Source(source) },
                        onToggleModel = onToggleModelShown,
                        onToggleMany = { shown -> onToggleManyShown(sourceModels.map { it.id }, shown) },
                        onRenameModel = { renameModelTarget = it },
                        onDeleteModel = { deleteTarget = ModelsDeleteTarget.Model(it) },
                        chipsOf = chipsOf,
                    )
                }

                if (sections == null) {
                    // A hub that says nothing of a machine's groups: one flat run of gateways, as before.
                    catalog.sources.forEach { source -> card(source, null) }
                } else {
                    sections.forEach { section ->
                        // A search hides the gateways it has no hit in, and the section that would then be empty.
                        val shown = section.sourceIds.filter { id -> q.isEmpty() || modelsBySource[id].orEmpty().isNotEmpty() }
                        if (shown.isEmpty() && section.own.isEmpty()) return@forEach
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            CatalogMachineHeading(section)
                            shown.forEach { id -> sourcesById[id]?.let { source -> card(source, section.placements[id]) } }
                            section.own.forEach { route -> OwnRouteCard(route, section.machine) }
                        }
                    }
                }
            }
            null -> Unit
        }

        if (status != null) {
            MachinesSection(
                machines = machines,
                busy = state.machineBusy,
                error = state.machineError,
                note = state.machineNote,
                onRecollect = onRecollectMachine,
                onProbe = onProbeMachine,
                onForget = onForgetMachine,
            )
        }

        if (catalog != null && machines.isNotEmpty()) {
            RecentCallsSection(
                machines = machines,
                // A gateway the list no longer has is still named by its id, and a machine the hub no longer knows
                // by the id the call came from (web `sources.find(...) ?? call.gateway`).
                sources = catalog.sources,
                selectedMachineId = state.selectedCallsMachineId,
                callsState = state.selectedCallsMachineId?.let { state.callsByMachine[it] },
                onSelectMachine = onSelectCallsMachine,
                onRefresh = { state.selectedCallsMachineId?.let(onRefreshCalls) },
            )
        }

        if (catalog != null) {
            SettingsSection(title = null) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(stringResource(R.string.settings_models_disable_title), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg)
                        Text(stringResource(R.string.settings_models_disable_hint), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
                    }
                    HapiButton(
                        label = stringResource(R.string.settings_models_disable_button),
                        onClick = { disableConfirmOpen = true },
                        enabled = !state.mutationBusy,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Destructive,
                        modifier = Modifier.testTag("models-disable-button"),
                    )
                }
            }
        }
    }

    deleteTarget?.let { target ->
        var busy by remember { mutableStateOf(false) }
        var err by remember { mutableStateOf<String?>(null) }
        val failText = stringResource(R.string.settings_models_save_failed)
        HapiAlertDialog(
            onDismissRequest = { if (!busy) deleteTarget = null },
            title = {
                Text(
                    stringResource(
                        when (target) {
                            is ModelsDeleteTarget.Source -> R.string.settings_models_gateway_delete
                            is ModelsDeleteTarget.Model -> R.string.settings_models_delete_model_title
                        },
                    ),
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        when (target) {
                            is ModelsDeleteTarget.Source -> stringResource(R.string.settings_models_gateway_delete_body, target.source.name)
                            is ModelsDeleteTarget.Model -> stringResource(R.string.settings_models_delete_model_body, target.model.name ?: target.model.model)
                        },
                    )
                    err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600) }
                }
            },
            confirmButton = {
                HapiDialogConfirmButton(
                    label = stringResource(R.string.sessions_action_delete),
                    variant = HapiButtonVariant.Destructive,
                    enabled = !busy,
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            try {
                                when (target) {
                                    is ModelsDeleteTarget.Source -> onDeleteSource(target.source.id)
                                    is ModelsDeleteTarget.Model -> onDeleteModel(target.model.id)
                                }
                                deleteTarget = null
                            } catch (c: CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                err = e.message?.takeIf { it.isNotBlank() } ?: failText
                            } finally {
                                busy = false
                            }
                        }
                    },
                )
            },
            dismissButton = {
                HapiDialogDismissButton(label = stringResource(R.string.home_cancel), enabled = !busy, onClick = { deleteTarget = null })
            },
        )
    }

    sourceEditTarget?.let { target ->
        SourceEditDialog(
            target = target,
            onDismiss = { sourceEditTarget = null },
            onRenameSource = onRenameSource,
            onSetAddress = onSetSourceAddress,
            onSetFastModel = onSetSourceFastModel,
            onAddModel = onAddModel,
        )
    }

    renameModelTarget?.let { model ->
        var draft by remember(model.id) { mutableStateOf(model.name ?: "") }
        var busy by remember { mutableStateOf(false) }
        var err by remember { mutableStateOf<String?>(null) }
        val failText = stringResource(R.string.settings_models_save_failed)
        HapiAlertDialog(
            onDismissRequest = { if (!busy) renameModelTarget = null },
            title = { Text(stringResource(R.string.settings_models_gateway_rename)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    HapiTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        placeholder = model.model,
                        label = stringResource(R.string.settings_models_gateway_model_name),
                        onDone = {},
                        onEscape = { if (!busy) renameModelTarget = null },
                        tag = "rename-model-input",
                        enabled = !busy,
                    )
                    err?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600) }
                }
            },
            confirmButton = {
                HapiDialogConfirmButton(
                    label = stringResource(R.string.settings_save),
                    enabled = !busy,
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            try {
                                onRenameModel(model.id, draft.trim().takeIf { it.isNotEmpty() })
                                renameModelTarget = null
                            } catch (c: CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                err = e.message?.takeIf { it.isNotBlank() } ?: failText
                            } finally {
                                busy = false
                            }
                        }
                    },
                )
            },
            dismissButton = {
                HapiDialogDismissButton(label = stringResource(R.string.home_cancel), enabled = !busy, onClick = { renameModelTarget = null })
            },
        )
    }

    if (disableConfirmOpen) {
        var busy by remember { mutableStateOf(false) }
        HapiAlertDialog(
            onDismissRequest = { if (!busy) disableConfirmOpen = false },
            title = { Text(stringResource(R.string.settings_models_disable_title)) },
            text = { Text(stringResource(R.string.settings_models_disable_confirm_body)) },
            confirmButton = {
                HapiDialogConfirmButton(
                    label = stringResource(R.string.settings_models_disable_button),
                    variant = HapiButtonVariant.Destructive,
                    enabled = !busy,
                    onClick = {
                        busy = true
                        scope.launch {
                            try {
                                onDisableCatalog()
                                disableConfirmOpen = false
                            } finally {
                                busy = false
                            }
                        }
                    },
                )
            },
            dismissButton = {
                HapiDialogDismissButton(label = stringResource(R.string.home_cancel), enabled = !busy, onClick = { disableConfirmOpen = false })
            },
        )
    }
}

/**
 * One heading of the grouped list: the machine whose groups follow, whether it
 * is online, and how many groups it has (web `ModelCatalogList` `sections`).
 */
@Composable
private fun CatalogMachineHeading(section: CatalogMachineSection) {
    val tokens = MaterialTheme.hapiTokens
    val machine = section.machine
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 2.dp, vertical = 2.dp).testTag("catalog-section-${section.key}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = machine?.name ?: stringResource(R.string.settings_models_group_unassigned),
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.SemiBold,
            color = tokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (machine != null) {
            // The dot says online the way the machine list does; grey when away.
            Box(
                Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(if (machine.online) tokens.badgeSuccessText else tokens.border),
            )
            Text(
                text = stringResource(
                    if (machine.online) R.string.settings_models_machine_online else R.string.settings_models_machine_offline,
                ),
                style = MaterialTheme.typography.bodySmall,
                color = if (machine.online) tokens.badgeSuccessText else MaterialTheme.hapi.hint,
            )
        }
        val count = section.sourceIds.size + section.own.size
        Text(
            text = pluralStringResource(R.plurals.settings_models_group_count, count, count),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.testTag("catalog-section-count-${section.key}"),
        )
    }
}

/**
 * What a group is for on its machine (web `GroupBadges`): which agent uses it,
 * whether it is dsh's default route, which of the machine's own routes lead to
 * it, and the other machines that have it as a group too.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GroupBadges(placement: CatalogCardPlacement) {
    val usage = when {
        placement.agents.contains("claude") && placement.agents.contains("dsh") -> R.string.settings_models_group_both
        placement.agents.contains("dsh") -> R.string.settings_models_group_dsh_only
        else -> R.string.settings_models_group_cc_only
    }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        GroupBadge(stringResource(usage))
        if (placement.fixed) GroupBadge(stringResource(R.string.settings_models_group_dsh_default))
        if (placement.routes.isNotEmpty()) {
            GroupBadge(stringResource(R.string.settings_models_group_dsh_routes, placement.routes.joinToString(", ")), monospace = true)
        }
        placement.alsoOn.forEach { machine ->
            GroupBadge(stringResource(R.string.settings_models_group_also_on, machine.name))
        }
    }
}

/** One badge of a group's heading (web `GROUP_BADGE_CLASS`). */
@Composable
private fun GroupBadge(text: String, monospace: Boolean = false) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = RoundedCornerShape(4.dp),
        color = tokens.subtleBg,
        border = BorderStroke(1.dp, tokens.border),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = if (monospace) FontFamily.Monospace else null,
            color = tokens.fg,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

/**
 * A dsh route of the machine's own whose key the runner could not read: its
 * models as the route lists them, and nothing to tick — there is no gateway of
 * the catalog behind it (web `sections[].own`).
 */
@Composable
private fun OwnRouteCard(route: ModelCatalogGroupView, machine: ModelCatalogMachineStatus?) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier = Modifier.fillMaxWidth().testTag("catalog-own-route-${route.name}")) {
        SettingsCard {
            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(route.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = tokens.fg)
                    if (machine != null) {
                        GroupBadges(
                            CatalogCardPlacement(
                                machine = machine,
                                agents = route.agents,
                                fixed = route.dsh?.fixed == true,
                                routes = route.dsh?.routes.orEmpty(),
                                alsoOn = emptyList(),
                            ),
                        )
                    }
                }
                route.routeModels.orEmpty().forEach { entry ->
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(entry.name ?: entry.id, style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
                        if (entry.name != null) {
                            Text(entry.id, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint)
                        }
                    }
                }
            }
        }
    }
}

/**
 * One machine that holds a gateway's key, under the line of the agent whose key
 * it is (web `SourceKeyHolders`' holder span): its name, then whether it is
 * online — the machine row's own `Online` / `Offline`, and nothing about its
 * relay (P6w: the key is there whether or not a call could be relayed right
 * now). Green when it is online, the hint colour when it is away.
 */
@Composable
private fun KeyHolderChip(machine: ModelCatalogMachineStatus) {
    val tokens = MaterialTheme.hapiTokens
    val online = modelCatalogKeyHolderOnline(machine)
    val words = stringResource(
        R.string.settings_models_gateway_key_holder,
        machine.name,
        stringResource(modelCatalogKeyHolderStateRes(machine)),
    )
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = if (online) tokens.badgeSuccessBg else tokens.subtleBg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = Modifier.testTag("key-holder-${machine.machineId}"),
    ) {
        Text(
            text = words,
            style = MaterialTheme.typography.bodySmall,
            color = if (online) tokens.badgeSuccessText else MaterialTheme.hapi.hint,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

/**
 * One gateway's card (web `ModelCatalogList` `renderCard`): a heading that folds
 * it — the gateway's name, what its machine uses it for, and how many of its
 * models are ticked of how many there are — over the body that was always
 * there: its address, the machines that hold its key, Claude Code's settings,
 * the read/add buttons, and one row per model with a reachability chip for each
 * machine (P6t).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CatalogGatewayCard(
    source: ModelCatalogSourceView,
    /** The models to draw: the search's hits, or all of them. */
    models: List<ModelCatalogModel>,
    /** Every model the catalog holds for this gateway: the ticked count's denominator, search or not. */
    allModels: List<ModelCatalogModel>,
    /** What the machine this card sits under uses the gateway for; null in the flat list. */
    placement: CatalogCardPlacement?,
    machines: List<ModelCatalogMachineStatus>,
    busy: Boolean,
    discovering: Boolean,
    folded: Boolean,
    onToggleFold: () -> Unit,
    onRenameSource: () -> Unit,
    onEditAddress: () -> Unit,
    onEditFastModel: () -> Unit,
    onToggleContext1m: (Boolean) -> Unit,
    onDiscover: () -> Unit,
    onAddModel: () -> Unit,
    onDeleteSource: () -> Unit,
    onToggleModel: (String, Boolean) -> Unit,
    onToggleMany: (Boolean) -> Unit,
    onRenameModel: (ModelCatalogModel) -> Unit,
    onDeleteModel: (ModelCatalogModel) -> Unit,
    /** One chip per machine, under each model's name (web `chipForMachine`). */
    chipsOf: (ModelCatalogModel) -> List<ModelCatalogChip> = { emptyList() },
) {
    val tokens = MaterialTheme.hapiTokens
    // One line per agent whose key this gateway can be (P6w): Claude Code's key
    // is one per machine, dsh's several — so the two are read, and listed, apart.
    val holderAgents = remember(source) { modelCatalogKeyHolderAgents(source) }
    val holdersByAgent = remember(machines, source.id, holderAgents) {
        holderAgents.associateWith { agent -> modelCatalogKeyHolders(machines, source.id, agent) }
    }
    val keyHoldersLabel = stringResource(R.string.settings_models_gateway_key_holders)
    val keyNowhere = stringResource(R.string.settings_models_gateway_key_nowhere)
    val shownCount = allModels.count { it.shownInPicker }
    // The fold's own words, for the heading's screen-reader label.
    val foldLabel = stringResource(if (folded) R.string.settings_models_fold_expand else R.string.settings_models_fold_collapse)
    Column {
        SettingsCard {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button, onClick = onToggleFold)
                    .semantics { contentDescription = foldLabel }
                    .padding(horizontal = 10.dp, vertical = 8.dp)
                    .testTag("gateway-fold-${source.id}"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = HapiIcons.Chevron,
                    contentDescription = null,
                    tint = MaterialTheme.hapi.hint,
                    modifier = Modifier.size(16.dp).rotate(if (folded) 0f else 90f),
                )
                Text(
                    text = source.name,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Text(
                    text = stringResource(R.string.settings_models_shown_count, shownCount, allModels.size),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    modifier = Modifier.testTag("gateway-count-${source.id}"),
                )
                Text(
                    text = stringResource(R.string.settings_models_gateway_rename),
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.link,
                    modifier = Modifier.clickable(enabled = !busy) { onRenameSource() },
                )
                Text(
                    text = stringResource(R.string.sessions_action_delete),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    modifier = Modifier.clickable(enabled = !busy) { onDeleteSource() },
                )
            }
            if (!folded) {
                SettingsDivider()
                Column(
                    modifier = Modifier.padding(12.dp).testTag("gateway-body-${source.id}"),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    placement?.let { GroupBadges(it) }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = source.baseUrl,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.weight(1f),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = stringResource(R.string.settings_models_gateway_address_edit),
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.link,
                            modifier = Modifier.clickable(enabled = !busy) { onEditAddress() },
                        )
                    }

                    // Key holders — one line per agent (web `SourceKeyHolders`):
                    // whose key it is, then the machines that hold it, each read
                    // online or away. A line nobody holds is said to be empty
                    // rather than left out, so "no machine has dsh's key here"
                    // is visible before a model is ticked.
                    if (holderAgents.isEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(keyHoldersLabel, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = MaterialTheme.hapi.hint)
                            Text(keyNowhere, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
                        }
                    } else {
                        Column(
                            modifier = Modifier.semantics { contentDescription = keyHoldersLabel },
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            holderAgents.forEach { agent ->
                                val holders = holdersByAgent[agent].orEmpty()
                                // One line per agent; its holders wrap under it when a machine is thin.
                                FlowRow(
                                    modifier = Modifier.fillMaxWidth().testTag("key-holders-$agent"),
                                    itemVerticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        text = stringResource(
                                            R.string.settings_models_gateway_key_on,
                                            stringResource(modelCatalogAgentLabelRes(agent)),
                                        ),
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = FontWeight.Medium,
                                        color = MaterialTheme.hapi.hint,
                                    )
                                    if (holders.isEmpty()) {
                                        Text(
                                            text = keyNowhere,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.hapi.hint,
                                        )
                                    } else {
                                        holders.forEach { machine ->
                                            KeyHolderChip(machine)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    source.claude?.let { claude ->
                        SettingsSwitchRow(
                            label = stringResource(R.string.settings_models_gateway_context_1m),
                            checked = claude.context1m,
                            onCheckedChange = onToggleContext1m,
                            enabled = !busy,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth().clickable(enabled = !busy) { onEditFastModel() }.padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(stringResource(R.string.settings_models_gateway_fast_model), style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
                            Text(claude.fastModel ?: "—", style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint)
                        }
                    }

                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        HapiButton(
                            label = stringResource(if (discovering) R.string.settings_models_gateway_discovering else R.string.settings_models_gateway_discover),
                            onClick = onDiscover,
                            enabled = !discovering && !busy,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                            modifier = Modifier.testTag("gateway-discover-${source.id}"),
                        )
                        HapiButton(
                            label = stringResource(R.string.settings_models_gateway_add_model),
                            onClick = onAddModel,
                            enabled = !busy,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                        )
                        if (models.isNotEmpty()) {
                            HapiButton(
                                label = stringResource(R.string.settings_models_show_all),
                                onClick = { onToggleMany(true) },
                                enabled = !busy,
                                size = HapiButtonSize.Small,
                                variant = HapiButtonVariant.Secondary,
                            )
                            HapiButton(
                                label = stringResource(R.string.settings_models_hide_all),
                                onClick = { onToggleMany(false) },
                                enabled = !busy,
                                size = HapiButtonSize.Small,
                                variant = HapiButtonVariant.Secondary,
                            )
                        }
                    }

                    if (models.isNotEmpty()) {
                        SettingsDivider()
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            models.forEach { model ->
                                ModelCatalogModelRow(
                                    model = model,
                                    busy = busy,
                                    onToggle = { shown -> onToggleModel(model.id, shown) },
                                    onRename = { onRenameModel(model) },
                                    onDelete = { onDeleteModel(model) },
                                    chips = chipsOf(model),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * One machine's chip under a model row (web `CHIP_CLASS`): green when some
 * agent on that machine reaches the gateway, red when none does and why, grey
 * when there is nothing to say yet — a machine away, never asked, on an old
 * hapi, or keeping its own setup for that agent.
 */
@Composable
private fun CatalogChipView(chip: ModelCatalogChip) {
    val tokens = MaterialTheme.hapiTokens
    val (background, foreground, border) = when (chip.kind) {
        ModelCatalogChipKind.OK -> Triple(tokens.badgeSuccessBg, tokens.badgeSuccessText, tokens.badgeSuccessBorder)
        ModelCatalogChipKind.BAD -> Triple(tokens.badgeErrorBg, tokens.badgeErrorText, tokens.badgeErrorBorder)
        ModelCatalogChipKind.MUTED -> Triple(tokens.subtleBg, MaterialTheme.hapi.hint, tokens.border)
    }
    val text = when (val note = chip.note) {
        ModelCatalogChipNote.Reachable -> stringResource(R.string.settings_models_chip_ok, chip.machineName)
        ModelCatalogChipNote.NotCheckedYet ->
            stringResource(R.string.settings_models_chip_muted, chip.machineName, stringResource(R.string.settings_models_chip_not_checked))
        ModelCatalogChipNote.OldRunner ->
            stringResource(R.string.settings_models_chip_muted, chip.machineName, stringResource(R.string.settings_models_chip_old_runner))
        ModelCatalogChipNote.Offline ->
            stringResource(R.string.settings_models_chip_muted, chip.machineName, stringResource(R.string.settings_models_chip_offline))
        ModelCatalogChipNote.Unsupported ->
            stringResource(R.string.settings_models_chip_muted, chip.machineName, stringResource(R.string.settings_models_chip_unsupported))
        ModelCatalogChipNote.OwnSetup ->
            stringResource(R.string.settings_models_chip_muted, chip.machineName, stringResource(R.string.settings_models_chip_own_setup))
        is ModelCatalogChipNote.Unavailable ->
            stringResource(R.string.settings_models_chip_bad, chip.machineName, stringResource(modelCatalogChipReasonRes(note.reasonCode)))
    }
    Surface(
        shape = RoundedCornerShape(4.dp),
        color = background,
        border = BorderStroke(1.dp, border),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = foreground,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp).testTag("model-chip-${chip.machineId}"),
        )
    }
}

/**
 * One row of the catalog's list, the tick that puts a model in the picker
 * included: the settings page's row, and — since P6r — the in-chat catalog
 * dialog's ([app.hapi.companion.feature.chat.SessionCatalogDialog]), which is
 * the Web's `ModelCatalogList` in `compact` dress: the same checkbox, name and
 * model id, without the rename/delete links a conversation has no business
 * offering.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ModelCatalogModelRow(
    model: ModelCatalogModel,
    /** A write is in flight, or the reader may not edit at all: the tick waits. */
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    /** The settings page's links; null in the in-chat dialog (web `compact`). */
    onRename: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
    /** One reachability chip per machine, under the model's name (P6t; the settings page's list only). */
    chips: List<ModelCatalogChip> = emptyList(),
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = modifier.fillMaxWidth().testTag("catalog-model-${model.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Checkbox(
            checked = model.shownInPicker,
            onCheckedChange = onToggle,
            enabled = !busy,
        )
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = model.name ?: model.model,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (model.missing == true) {
                    Text(
                        text = stringResource(R.string.settings_models_missing_badge),
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.badgeWarningText,
                    )
                }
            }
            if (model.name != null && model.name != model.model) {
                Text(model.model, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint)
            }
            if (chips.isNotEmpty()) {
                // Which machine can reach this gateway for this model, which cannot and why, and which was never
                // asked (web `chipForMachine`): said before the operator ticks a model a machine cannot run.
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.padding(top = 2.dp),
                ) {
                    chips.forEach { chip -> CatalogChipView(chip) }
                }
            }
        }
        if (onRename != null) {
            Text(
                text = stringResource(R.string.settings_models_gateway_rename),
                style = MaterialTheme.typography.bodySmall,
                color = tokens.link,
                modifier = Modifier.clickable(enabled = !busy, onClick = onRename).padding(4.dp),
            )
        }
        if (onDelete != null) {
            Text(
                text = stringResource(R.string.sessions_action_delete),
                style = MaterialTheme.typography.bodySmall,
                color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                modifier = Modifier.clickable(enabled = !busy, onClick = onDelete).padding(4.dp),
            )
        }
    }
}

/**
 * The web's `modelCatalog.machine.agentStatus.*` ids (`shared/src/modelCatalog.ts`
 * `ModelCatalogAgentStatusSchema`, plus the two a runner adds for itself), or
 * null for a status this build has no words for — the caller then shows the
 * hub's own string rather than inventing a translation.
 */
internal fun modelCatalogAgentStatusId(status: String): String? = when (status) {
    "managed", "routes", "legacy", "unconfigured", "unsupported", "old-runner", "not-collected" -> status
    else -> null
}

/**
 * One agent's line under a machine's name, in the web's shape
 * (`ModelCatalogMachines.tsx:21–24`): `Claude Code · Ready — note`, where the
 * flavor name and the status come from this app's four languages and the
 * note is the hub's own text, untranslated. A status this build does not know
 * stays as the hub sent it.
 */
@Composable
internal fun agentStatusLine(agent: String, status: String, note: String?): String {
    val flavor = stringResource(
        if (agent == "dsh") R.string.settings_models_flavor_dsh else R.string.settings_models_flavor_claude,
    )
    val words = modelCatalogAgentStatusId(status)?.let { id ->
        stringResource(
            when (id) {
                "managed" -> R.string.settings_models_agent_status_managed
                "routes" -> R.string.settings_models_agent_status_routes
                "legacy" -> R.string.settings_models_agent_status_legacy
                "unconfigured" -> R.string.settings_models_agent_status_unconfigured
                "unsupported" -> R.string.settings_models_agent_status_unsupported
                "old-runner" -> R.string.settings_models_agent_status_old_runner
                else -> R.string.settings_models_agent_status_not_collected
            },
        )
    } ?: status
    val trimmedNote = note?.trim()?.takeIf { it.isNotEmpty() }
    return "$flavor · $words" + (trimmedNote?.let { " — $it" } ?: "")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MachinesSection(
    machines: List<ModelCatalogMachineStatus>,
    busy: MachineBusyAction?,
    error: Pair<String, String>?,
    /** A machine's runner not being connected yet, which is not a failure (P6s). */
    note: MachineNote? = null,
    onRecollect: (String) -> Unit,
    onProbe: (String) -> Unit,
    onForget: (String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    SettingsSection(title = stringResource(R.string.settings_models_machines_section)) {
        if (machines.isEmpty()) {
            Text(
                text = stringResource(R.string.settings_models_machines_none),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(14.dp),
            )
        } else {
            machines.forEachIndexed { idx, m ->
                if (idx > 0) SettingsDivider()
                val machineBusy = if (busy?.machineId == m.machineId) busy.kind else null
                val canAsk = m.online && m.capable && m.gone != true
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(
                            Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(if (m.online) tokens.badgeSuccessText else tokens.border),
                        )
                        Text(m.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, color = tokens.fg, modifier = Modifier.weight(1f))
                        Text(
                            text = if (m.gone == true) {
                                stringResource(R.string.settings_models_machine_gone)
                            } else {
                                val conn = stringResource(if (m.online) R.string.settings_models_machine_online else R.string.settings_models_machine_offline)
                                val relay = stringResource(if (m.relayConnected) R.string.settings_models_machine_relay_ok else R.string.settings_models_machine_relay_down)
                                "$conn · $relay"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = if (m.relayConnected && m.gone != true) tokens.badgeSuccessText else MaterialTheme.hapi.hint,
                        )
                    }
                    // Web `agentStatusLine` (`ModelCatalogMachines.tsx:21–24`):
                    // the flavor's own name, then what the machine does with it
                    // in our words, then the hub's note verbatim — the note is
                    // the machine's own sentence and is never translated here.
                    Text(
                        text = agentStatusLine("claude", m.claude.status, m.claude.note),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.testTag("machine-agent-claude-${m.machineId}"),
                    )
                    Text(
                        text = agentStatusLine("dsh", m.dsh.status, m.dsh.note),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.testTag("machine-agent-dsh-${m.machineId}"),
                    )
                    // Why the last read of this machine failed, and when: the hub's code in the page's words, and
                    // the code itself for one this build has not learned (web `machine.lastReadFailed`).
                    m.lastReadError?.let { failed ->
                        val reason = modelCatalogReadErrorRes(failed.code)?.let { stringResource(it) } ?: failed.code
                        Text(
                            text = stringResource(
                                R.string.settings_models_machine_last_read_failed,
                                formatCallAuditTime(failed.at),
                                reason,
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (m.online) {
                                if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
                            } else {
                                MaterialTheme.hapi.hint
                            },
                            modifier = Modifier.testTag("machine-last-read-failed-${m.machineId}"),
                        )
                    }
                    if (error?.first == m.machineId) {
                        Text(
                            text = error.second.ifEmpty { stringResource(R.string.settings_models_machine_action_failed) },
                            style = MaterialTheme.typography.bodySmall,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                            modifier = Modifier.testTag("machine-error-${m.machineId}"),
                        )
                    }
                    if (note?.machineId == m.machineId) {
                        // Not a failure: nothing was tried and nothing was marked unreachable. Goes once the hub has
                        // tried this machine again (the note is dropped when the status shows a later check).
                        Text(
                            text = stringResource(R.string.settings_models_machine_notice_handlers_not_registered),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.testTag("machine-note-${m.machineId}"),
                        )
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        HapiButton(
                            label = stringResource(if (machineBusy == MachineBusyAction.Kind.RECOLLECT) R.string.settings_models_machine_recollecting else R.string.settings_models_machine_recollect),
                            onClick = { onRecollect(m.machineId) },
                            enabled = canAsk && machineBusy == null,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                            modifier = Modifier.testTag("machine-recollect-${m.machineId}"),
                        )
                        HapiButton(
                            label = stringResource(if (machineBusy == MachineBusyAction.Kind.PROBE) R.string.settings_models_machine_probing else R.string.settings_models_machine_probe),
                            onClick = { onProbe(m.machineId) },
                            enabled = canAsk && machineBusy == null,
                            size = HapiButtonSize.Small,
                            variant = HapiButtonVariant.Outline,
                        )
                        // A machine the hub no longer knows, or one that is away and not wanted in the list: forgotten
                        // until it is back (web `machine.gone || !machine.online`).
                        if (m.gone == true || !m.online) {
                            HapiButton(
                                label = stringResource(R.string.settings_models_machine_forget),
                                onClick = { onForget(m.machineId) },
                                enabled = machineBusy == null,
                                size = HapiButtonSize.Small,
                                variant = HapiButtonVariant.Destructive,
                                modifier = Modifier.testTag("machine-forget-${m.machineId}"),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RecentCallsSection(
    machines: List<ModelCatalogMachineStatus>,
    /** The list's gateways, so a call names the gateway it was made to rather than its id (P6s). */
    sources: List<ModelCatalogSourceView> = emptyList(),
    selectedMachineId: String?,
    callsState: ModelCallsAuditState?,
    onSelectMachine: (String) -> Unit,
    onRefresh: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    SettingsSection(
        title = stringResource(R.string.settings_models_calls_section),
        titleTrailing = {
            HapiButton(
                label = stringResource(R.string.settings_models_calls_refresh),
                onClick = onRefresh,
                enabled = callsState?.loading != true,
                size = HapiButtonSize.Small,
                variant = HapiButtonVariant.Outline,
            )
        },
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            // What this section is about, in the page's own words (web `modelCatalog.calls.description`): calls that
            // went through the hub because the gateway's key is on another machine — and what is never recorded.
            Text(
                text = stringResource(R.string.settings_models_calls_description),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("model-calls-description"),
            )
            if (machines.size > 1) {
                SettingsChoiceGroup(
                    label = stringResource(R.string.settings_models_machines_section),
                    options = machines.map { SettingsChoice(value = it.machineId, label = it.name) },
                    selected = selectedMachineId ?: machines.first().machineId,
                    onSelect = onSelectMachine,
                    showLabel = false,
                )
            }
            when {
                callsState == null || callsState.loading -> {
                    Text(stringResource(R.string.app_loading), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                }
                callsState.error != null -> {
                    Text(
                        text = callsState.error.ifEmpty { stringResource(R.string.settings_models_load_failed) },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    )
                }
                callsState.response != null -> {
                    val res = callsState.response
                    Text(
                        text = pluralStringResource(R.plurals.settings_models_calls_retained, res.retainedDays, res.retainedDays),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                    val refused = res.refusedWithoutToken?.total ?: 0L
                    val limited = res.rateLimited?.total ?: 0L
                    if (res.refusedWithoutToken != null || res.rateLimited != null) {
                        // Said also when it is nothing, as the web says it: the hub counts what its entry turned away
                        // without a row, in all and in the last hour (`lastHour` — the field this port read as
                        // `lastAt` and so always showed 0).
                        Text(
                            text = stringResource(
                                R.string.settings_models_calls_counters,
                                refused,
                                limited,
                                res.refusedWithoutToken?.lastHour ?: 0L,
                                res.rateLimited?.lastHour ?: 0L,
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = tokens.badgeWarningText,
                            modifier = Modifier.testTag("model-calls-blocked"),
                        )
                    }
                    if (res.calls.isEmpty()) {
                        Text(stringResource(R.string.settings_models_calls_empty), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                    } else {
                        res.calls.take(25).forEach { call ->
                            CallAuditRowItem(call, sources = sources, machines = machines)
                        }
                    }
                }
            }
        }
    }
}

/**
 * One call that went through the hub: when, to which gateway and model, how it
 * ended (and, when it did not end well, the gateway's status and why — by the
 * hub's reason code, in this page's words), which machine the hub was waiting on
 * when it refused, and how much went both ways (web `ModelCatalogCalls.tsx`
 * `CallRow`).
 *
 * A refused call never left the hub: nothing was sent or received and it took no
 * time, so those three are not claimed for it.
 */
@Composable
private fun CallAuditRowItem(
    call: ModelCallAuditRow,
    sources: List<ModelCatalogSourceView> = emptyList(),
    machines: List<ModelCatalogMachineStatus> = emptyList(),
) {
    val tokens = MaterialTheme.hapiTokens
    val tone = modelCatalogCallTone(call)
    val badgeColor = when (tone) {
        "ok" -> tokens.badgeSuccessText
        "error" -> if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
        "refused" -> tokens.badgeWarningText
        else -> MaterialTheme.hapi.hint
    }
    // A gateway the list no longer has is still named, by its id; so is a machine the hub no longer knows.
    val gatewayName = sources.firstOrNull { it.id == call.gateway }?.name ?: call.gateway
    val providerName = call.provider?.let { id -> machines.firstOrNull { it.machineId == id }?.name ?: id }
    val refused = call.end == "refused"
    val status = modelCatalogCallGatewayStatus(call)
    // The page's words for the hub's code; the hub's own sentence for a code this build has not learned, and the
    // code itself when the hub wrote neither. Null when the gateway's status says it all (`gateway-<status>`).
    val reason = when (val words = modelCatalogCallReasonText(call)) {
        null -> null
        is ModelCallReasonText.Words -> stringResource(words.res)
        is ModelCallReasonText.Raw -> words.text
    }
    // Of a refusal the hub names the machine that holds the gateway's key, the one it was waiting on.
    val waitedFor = providerName?.takeIf { refused }
    Column(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp).testTag("model-call-row")) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(formatCallAuditTime(call.at), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint)
            Text(gatewayName, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, color = tokens.fg, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            // How the call ended, in the page's words: a status alone reads as a number nobody can act on.
            Text(
                text = stringResource(modelCatalogCallEndRes(tone)),
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.SemiBold,
                color = badgeColor,
            )
            Text(modelCatalogCallDuration(call.ms), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint)
        }
        val details = buildList {
            call.model?.let(::add)
            call.caller?.let { caller -> add(call.provider?.let { provider -> "$caller → $provider" } ?: caller) }
            status?.let { add(stringResource(R.string.settings_models_calls_gateway_status, it)) }
            reason?.let(::add)
            waitedFor?.let { add(stringResource(R.string.settings_models_calls_provider, it)) }
            if (!refused) {
                call.bytesIn?.let { add(stringResource(R.string.settings_models_calls_sent, UsageMath.formatBytes(it))) }
                call.bytesOut?.let { add(stringResource(R.string.settings_models_calls_received, UsageMath.formatBytes(it))) }
            }
        }
        if (details.isNotEmpty()) {
            Text(
                details.joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
            )
        }
    }
}

@Composable
private fun SourceEditDialog(
    target: SourceEditTarget,
    onDismiss: () -> Unit,
    onRenameSource: suspend (String, String) -> Unit,
    onSetAddress: suspend (String, String) -> Unit,
    onSetFastModel: suspend (String, String?) -> Unit,
    onAddModel: suspend (String, String, String?) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()
    var primary by remember(target) {
        mutableStateOf(
            when (target) {
                is SourceEditTarget.Rename -> target.source.name
                is SourceEditTarget.Address -> target.source.baseUrl
                is SourceEditTarget.FastModel -> target.source.claude?.fastModel ?: ""
                is SourceEditTarget.AddModel -> ""
            },
        )
    }
    var secondary by remember(target) { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val failText = stringResource(R.string.settings_models_save_failed)

    HapiAlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = {
            Text(
                stringResource(
                    when (target) {
                        is SourceEditTarget.Rename -> R.string.settings_models_gateway_rename
                        is SourceEditTarget.Address -> R.string.settings_models_gateway_address_edit
                        is SourceEditTarget.FastModel -> R.string.settings_models_gateway_fast_model
                        is SourceEditTarget.AddModel -> R.string.settings_models_gateway_add_model
                    },
                ),
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                HapiTextField(
                    value = primary,
                    onValueChange = { primary = it; error = null },
                    placeholder = "",
                    label = stringResource(
                        when (target) {
                            is SourceEditTarget.Rename -> R.string.settings_models_gateway_rename
                            is SourceEditTarget.Address -> R.string.settings_models_gateway_address
                            is SourceEditTarget.FastModel -> R.string.settings_models_gateway_fast_model
                            is SourceEditTarget.AddModel -> R.string.settings_models_gateway_model_id
                        },
                    ),
                    onDone = {},
                    onEscape = { if (!busy) onDismiss() },
                    tag = "source-edit-primary",
                    enabled = !busy,
                )
                if (target is SourceEditTarget.AddModel) {
                    HapiTextField(
                        value = secondary,
                        onValueChange = { secondary = it },
                        placeholder = "",
                        label = stringResource(R.string.settings_models_gateway_model_name),
                        onDone = {},
                        onEscape = { if (!busy) onDismiss() },
                        tag = "source-edit-secondary",
                        enabled = !busy,
                    )
                }
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600) }
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(R.string.settings_save),
                enabled = !busy,
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            when (target) {
                                is SourceEditTarget.Rename -> onRenameSource(target.source.id, primary)
                                is SourceEditTarget.Address -> onSetAddress(target.source.id, primary)
                                is SourceEditTarget.FastModel -> onSetFastModel(target.source.id, primary)
                                is SourceEditTarget.AddModel -> onAddModel(target.source.id, primary, secondary)
                            }
                            onDismiss()
                        } catch (c: CancellationException) {
                            throw c
                        } catch (e: Exception) {
                            error = e.message?.takeIf { it.isNotBlank() } ?: failText
                        } finally {
                            busy = false
                        }
                    }
                },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(label = stringResource(R.string.home_cancel), enabled = !busy, onClick = onDismiss)
        },
    )
}

@Composable
private fun buildStatusSummaryLine(status: ModelCatalogStatusResponse): String? {
    val catalog = status.catalog ?: return null
    val gateways = catalog.sources.size
    val shown = catalog.models.count { it.shownInPicker }
    val gPart = pluralStringResource(R.plurals.settings_models_gateway_count, gateways, gateways)
    val mPart = pluralStringResource(R.plurals.settings_models_shown_count, shown, shown)
    val notReady = modelCatalogMachinesNotReady(status.machines)
    val machinePart = when {
        status.machines.isEmpty() -> stringResource(R.string.settings_models_no_machines)
        notReady.isEmpty() -> stringResource(R.string.settings_models_machines_synced)
        else -> stringResource(R.string.settings_models_machines_waiting, notReady.joinToString(", "))
    }
    return "$gPart · $mPart · $machinePart"
}

private fun formatCallAuditTime(at: Long): String =
    SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(Date(at))
