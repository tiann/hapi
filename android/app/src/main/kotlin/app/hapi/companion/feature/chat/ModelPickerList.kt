package app.hapi.companion.feature.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.catalog.PermissionModeTone

/** A picker group in which no model can be used where the session runs: how many rows it has, and why when all say the same (null once two differ). */
data class UnreachableModelGroup(val count: Int, val reason: String?)

/**
 * The arithmetic of a model picker's rows — web `HappyComposer`'s model menu
 * over `AssistantChat/modelOptions.ts` (`unreachableModelGroups`,
 * `filterModelOptions`, `modelListIsLong`, `foldGatewaysByDefault`). Pure, so
 * the settings sheet's list and the branch dialog's are decided the same way,
 * and from the JVM.
 */
object ModelPickerList {
    /** More gateways than this and the list is long. */
    const val LONG_LIST_GATEWAYS = 2

    /** More rows than this and the list is long; and every gateway but the session's then starts folded. */
    const val LONG_LIST_ROWS = 12

    /** The gateways the rows name, in their order, each with how many rows sit under it (the Default row names none). */
    fun gatewaySizes(options: List<CatalogOption>): Map<String, Int> {
        val sizes = linkedMapOf<String, Int>()
        for (option in options) {
            val group = option.group ?: continue
            sizes[group] = (sizes[group] ?: 0) + 1
        }
        return sizes
    }

    /**
     * Web `modelListIsLong`: more than two gateways, or more than a dozen
     * rows (the Default row among them). Such a list gets a filter over model
     * and gateway names, and its gateways can be folded from their headings.
     */
    fun isLong(options: List<CatalogOption>): Boolean =
        gatewaySizes(options).size > LONG_LIST_GATEWAYS || options.size > LONG_LIST_ROWS

    /**
     * Web `foldGatewaysByDefault`: with more than a dozen models every
     * gateway but the one the session is on starts folded to its name — eight
     * gateways with fifty models cannot be told apart otherwise, and the
     * sheet read as "only the first gateway".
     */
    fun foldsGatewaysByDefault(options: List<CatalogOption>): Boolean = options.size > LONG_LIST_ROWS

    /**
     * Web `unreachableModelGroups`: the groups in which no model can be used
     * where the session runs — every row greyed out, which is what a gateway
     * whose key is elsewhere looks like when no machine holding one is
     * connected — with how many models each holds and, when every greyed row
     * says the same thing, that reason. The picker shows such a group folded
     * to its name, so that it does not push the models that can be used out
     * of sight.
     */
    fun unreachableGroups(options: List<CatalogOption>): Map<String, UnreachableModelGroup> {
        val sizes = mutableMapOf<String, Int>()
        val disabled = mutableMapOf<String, Int>()
        // Per group, the one reason all its greyed rows give — or null once two differ.
        val reasons = mutableMapOf<String, String?>()
        for (option in options) {
            val group = option.group ?: continue
            sizes[group] = (sizes[group] ?: 0) + 1
            if (option.enabled) continue
            disabled[group] = (disabled[group] ?: 0) + 1
            val reason = option.unavailableReason
            if (!reasons.containsKey(group)) reasons[group] = reason
            else if (reasons[group] != reason) reasons[group] = null
        }
        val groups = linkedMapOf<String, UnreachableModelGroup>()
        for ((group, size) in sizes) {
            if (size > 0 && disabled[group] == size) groups[group] = UnreachableModelGroup(count = size, reason = reasons[group])
        }
        return groups
    }

    /**
     * Web `filterModelOptions`: what the picker shows while something is
     * typed into its filter — the rows whose model or gateway contains it,
     * either way round in case. "Default" is no model and goes with the rest
     * until the filter is cleared. Greyed rows stay in: a gateway one cannot
     * reach is still what was looked for.
     */
    fun filter(options: List<CatalogOption>, query: String): List<CatalogOption> {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) return options
        return options.filter { option ->
            option.value != null &&
                (option.label.lowercase().contains(needle) || (option.group ?: "").lowercase().contains(needle))
        }
    }
}

private val GatewaySetSaver = listSaver<Set<String>, String>(save = { it.toList() }, restore = { it.toSet() })

/** The filter box of a long list (web `data-testid="model-picker-filter"`). */
const val MODEL_PICKER_FILTER_TAG = "chat-config-model-filter"

/** A gateway's heading when it can be folded (web `data-testid="model-picker-gateway"`). */
const val MODEL_PICKER_GATEWAY_TAG = "chat-config-model-gateway"

/** A model row of the picker; [CatalogOption.value] is its `value` semantic property. */
const val MODEL_PICKER_ROW_TAG = "chat-config-model-row"

/**
 * The rows of a model picker — the session's settings sheet and the branch
 * dialog's — as the web's `HappyComposer` lists them: each gateway's rows
 * under its name. A long list ([ModelPickerList.isLong]: more than two
 * gateways, or more than a dozen models) gets a filter over model and gateway
 * names, and its gateways can be folded from their headings; with more than a
 * dozen models every gateway but the one the picked row is on starts folded to
 * its name. A gateway no model of which can be used where the session runs is
 * folded to its name always, saying why and how many models are under it. A
 * gateway the machine cannot reach is still listed: the models that can be
 * used must not be pushed out of sight by those that cannot.
 *
 * [isSelected] names the picked row (the session's model in the sheet, the
 * pending choice in the branch dialog): its gateway is the one that never
 * folds by default. [pickEnabled] says whether a row can be picked at all (a
 * model the machine cannot use, a session under local terminal control), and
 * [disabledReason] why it cannot, in the page's words; [onPick] gets the row.
 * [gatewayReason] puts a folded gateway's own code of why (the one all its
 * greyed rows give) in the page's words the same way.
 */
@Composable
internal fun ModelPickerRows(
    options: List<CatalogOption>,
    isSelected: (CatalogOption) -> Boolean,
    pickEnabled: (CatalogOption) -> Boolean,
    disabledReason: (CatalogOption) -> String?,
    onPick: (CatalogOption) -> Unit,
    gatewayReason: (String) -> String = { it },
) {
    var filter by rememberSaveable { mutableStateOf("") }
    val filtering = filter.trim().isNotEmpty()
    val shown = ModelPickerList.filter(options, filter)
    val unreachable = ModelPickerList.unreachableGroups(options)
    val sizes = ModelPickerList.gatewaySizes(options)
    val long = ModelPickerList.isLong(options)
    val foldByDefault = ModelPickerList.foldsGatewaysByDefault(options)
    // The gateway the picked row is on is the one that starts open when the others start folded.
    val pickedGateway = options.firstOrNull { isSelected(it) }?.group
    // Folded to its name: closed by hand, or by default on a long list unless opened by hand. Nothing is while a filter
    // is typed — except a gateway that cannot be reached, which has its own folding (by its name, which says why).
    var opened by rememberSaveable(stateSaver = GatewaySetSaver) { mutableStateOf(emptySet<String>()) }
    var closed by rememberSaveable(stateSaver = GatewaySetSaver) { mutableStateOf(emptySet<String>()) }
    var unfolded by rememberSaveable(stateSaver = GatewaySetSaver) { mutableStateOf(emptySet<String>()) }
    val isFolded: (String) -> Boolean = { group ->
        val away = unreachable[group]
        if (away != null) {
            group !in unfolded
        } else {
            long && !filtering && (group in closed || (foldByDefault && group != pickedGateway && group !in opened))
        }
    }
    // A heading opens its gateway's rows when they are folded, and folds them when they are open.
    val toggle: (String, Boolean) -> Unit = { group, foldedNow ->
        if (foldedNow) {
            opened = opened + group
            unfolded = unfolded + group
            closed = closed - group
        } else {
            closed = closed + group
            opened = opened - group
            unfolded = unfolded - group
        }
    }

    if (long) {
        OutlinedTextField(
            value = filter,
            onValueChange = { filter = it },
            modifier = Modifier.fillMaxWidth().padding(top = 2.dp).testTag(MODEL_PICKER_FILTER_TAG),
            singleLine = true,
            placeholder = { Text(stringResource(R.string.chat_config_model_filter_placeholder)) },
            leadingIcon = {
                Icon(
                    Icons.Default.Search,
                    contentDescription = stringResource(R.string.chat_config_model_filter_placeholder),
                )
            },
        )
    }

    shown.forEachIndexed { index, option ->
        // Each gateway's rows sit under its name.
        val group = option.group
        if (group != null && group != shown.getOrNull(index - 1)?.group) {
            val away = unreachable[group]
            if (away != null || long) {
                ModelGatewayHeading(
                    name = group,
                    // What every greyed row of the group says ("that machine is offline"), else that the gateway cannot be
                    // reached; or, for a gateway that can be used, how many models are under it — so that a folded one says
                    // what it holds.
                    note = if (away != null) {
                        val reason = away.reason
                        if (reason != null) {
                            stringResource(R.string.chat_config_gateway_unreachable_reason, gatewayReason(reason), away.count)
                        } else {
                            stringResource(R.string.chat_config_gateway_unreachable, away.count)
                        }
                    } else {
                        pluralStringResource(R.plurals.chat_config_gateway_models, sizes[group] ?: 0, sizes[group] ?: 0)
                    },
                    expanded = !isFolded(group),
                    onToggle = { toggle(group, isFolded(group)) },
                )
            } else {
                GroupTitle(group)
            }
        }
        if (group == null || !isFolded(group)) {
            OptionRow(
                label = option.label,
                selected = isSelected(option),
                enabled = pickEnabled(option),
                // Why a row the machine cannot use is greyed out, in the page's words (one that only waits — while a
                // choice is being sent — says nothing).
                reason = if (option.enabled) null else disabledReason(option),
                onClick = { onPick(option) },
                modifier = Modifier.testTag(MODEL_PICKER_ROW_TAG),
            )
        }
    }
    if (filtering && shown.isEmpty()) {
        Text(
            text = stringResource(R.string.chat_config_model_filter_empty),
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(vertical = 6.dp),
        )
    }
}

/**
 * A gateway's name over its rows when the list can be folded (web
 * `sticky top-0 z-10 flex w-full items-center justify-between px-3 pt-2 pb-0.5
 * text-xs font-medium text-[var(--app-hint)]`): a button that folds and opens
 * them, saying what is under it, with the chevron turned once it is open.
 */
@Composable
private fun ModelGatewayHeading(name: String, note: String, expanded: Boolean, onToggle: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(start = 12.dp, top = 8.dp, bottom = 2.dp)
            .testTag(MODEL_PICKER_GATEWAY_TAG),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = name,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.hapi.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        Text(
            text = note,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(start = 8.dp),
        )
        Icon(
            imageVector = HapiIcons.Chevron,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(horizontal = 8.dp).size(16.dp).rotate(if (expanded) 90f else 0f),
        )
    }
}

/** A gateway's name over its rows, for a list too short to fold (web `px-3 pt-2 pb-0.5 text-xs font-medium text-[var(--app-hint)]`). */
@Composable
internal fun GroupTitle(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 2.dp),
    )
}

/**
 * One choosing row. One that is not [enabled] — a model the hub's catalog
 * says this machine cannot use — cannot be picked, is drawn at half strength
 * (the web's `opacity-50`) and has [reason] beside its label.
 */
@Composable
internal fun OptionRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    tone: PermissionModeTone? = null,
    enabled: Boolean = true,
    reason: String? = null,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            // Half strength while disabled: one layer that is always there and only changes its alpha.
            .graphicsLayer { alpha = if (enabled) 1f else 0.5f }
            .selectable(selected = selected, enabled = enabled, onClick = onClick)
            .padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = null)
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = when (tone) {
                PermissionModeTone.Danger -> MaterialTheme.colorScheme.error
                PermissionModeTone.Warning -> MaterialTheme.colorScheme.tertiary
                else -> MaterialTheme.colorScheme.onSurface
            },
            modifier = Modifier
                .padding(start = 8.dp)
                .weight(1f, fill = false),
        )
        if (reason != null) {
            Text(
                text = reason,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 12.dp),
            )
        }
    }
}
