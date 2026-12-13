package app.hapi.companion.feature.newsession

import android.text.format.DateFormat
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiDropdownMenu
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuKind
import app.hapi.companion.ui.components.HapiMenuSurface
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.HapiTextFieldSize
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.CodexLocalSessionSummary
import java.text.SimpleDateFormat
import java.util.Date

/**
 * The Codex history-import dialog (web `CodexSessionSyncDialog`, as the create form opens it: several at a time),
 * 388 wide on a 412 phone. A header at the left — the title at 16/16 semibold and, 14px under it, the description
 * at 14/20 in the hint colour — with the small secondary "Restart Codex client" at the right of the title's line,
 * 40px kept clear for the close button. 16px under the header a column whose parts are 12px apart: the count
 * ("1 session selected", "%d sessions selected") beside Clear all and Select all (two small secondary buttons,
 * 32px, 8px apart); once there is a list, the work directory — its name at 12/16 over a select 32px tall, a
 * hairline, 6px corners, the name 8px in and a 16px chevron 12px from the end — and, 12px under its name, the
 * search: its name at 12/16 over a box the same size with the placeholder in it; the rows in a box with 8px
 * corners and a hairline, at most half the window high and scrolled inside — 8px above and under and 12 at the
 * sides of each, a hairline between rows, a 16px checkbox 4px down beside four lines 2px apart: the title at
 * 14/20 medium with its pills after it, in the web's order — Original, Fork, Linked, Imported: 10px in the hint
 * colour on the secondary ground, 8px at the sides and 2 above and under, round —, the last message or the
 * originator at 12/16, then "Working directory" and the path in a monospace face, then the time, the last two at
 * 11px, everything but the title in the hint colour; and Cancel and Import at the end — Import is a secondary
 * button here, as on the web. A long press on a row opens its archive menu over the row's top right corner,
 * where the web's right click or long press does.
 *
 * The web says what a restart, an archive or an import came to in toasts over the dialog; the app's toasts are
 * under a dialog window, so the ones that leave it open are said in it: a restart's outcome under the header, a
 * failed archive in the red box the web draws for it, a failed import in red under the rows.
 *
 * Until 2026-12-05 this was a Material bottom sheet.
 */
@Composable
fun CodexSessionSyncDialog(
    state: CodexImportUiState,
    onDismiss: () -> Unit,
    onToggleSession: (String) -> Unit,
    onSelectAll: () -> Unit,
    onClearSelection: () -> Unit,
    onWorkdirFilterChange: (String) -> Unit,
    onSearchQueryChange: (String) -> Unit,
    onConfirm: () -> Unit,
    onArchive: (String) -> Unit,
    onRestart: () -> Unit,
) {
    val workdirOptions = CodexImportLogic.workdirOptions(state.sessions)
    val filtered = CodexImportLogic.filterSessions(state.sessions, state.workdirFilter, state.searchQuery)
    val loading = state.loading
    val pending = state.importing
    val tokens = MaterialTheme.hapiTokens
    val locale = LocalConfiguration.current.locales[0]
    // Web: `new Date(session.modifiedAt).toLocaleString()` — the numeric date and the time, in the locale's own order.
    val dateFormat = remember(locale) {
        SimpleDateFormat(DateFormat.getBestDateTimePattern(locale, "yMdHms"), locale)
    }
    // Web `max-h-[50vh]`: half the window, as the dialog's own window has it.
    val halfWindow = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() / 2 }
    // Web keeps the open archive menu in dialog state (`archiveMenuSessionId`).
    var archiveMenuSessionId by remember { mutableStateOf<String?>(null) }
    // `text-base font-semibold leading-none tracking-tight`
    val titleStyle = MaterialTheme.typography.bodyLarge.copy(
        fontWeight = FontWeight.SemiBold,
        letterSpacing = (-0.4).sp,
        lineHeight = 16.sp,
    )

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        // The web's dialog caps itself at `max-w-xl`: on a 412 phone it is the full `w-[calc(100vw-24px)]`, 388 wide.
        edgeInset = 12.dp,
        header = {
            // `flex items-start justify-between gap-3 pr-10`
            Row(Modifier.fillMaxWidth().padding(end = 40.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(Modifier.weight(1f).testTag("codex-import-dialog-header")) {
                    Text(
                        text = stringResource(R.string.codex_sync_title),
                        style = titleStyle,
                        maxLines = 1,
                        modifier = Modifier.testTag("codex-import-title").semantics { heading() },
                    )
                    // `space-y-1.5` between a header's children, and the description's own `mt-2`: 14 under the title.
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = stringResource(R.string.codex_sync_description),
                        style = MaterialTheme.typography.bodyMedium,
                        color = tokens.hint,
                        modifier = Modifier.testTag("codex-import-description"),
                    )
                }
                HapiButton(
                    label = if (state.restartingDesktop) stringResource(R.string.codex_sync_restart_confirming) else stringResource(R.string.codex_sync_restart),
                    onClick = onRestart,
                    enabled = !state.restartingDesktop,
                    variant = HapiButtonVariant.Secondary,
                    size = HapiButtonSize.Small,
                    modifier = Modifier.testTag("codex-import-restart"),
                )
            }
        },
        content = {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                // What the web says in toasts (`codexSync.restart.started.*`, `restart.failed.*`).
                if (state.restartStarted) {
                    Text(
                        text = stringResource(R.string.codex_sync_restart_started_title) + "\n" + stringResource(R.string.codex_sync_restart_started_body),
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        modifier = Modifier.testTag("codex-import-restart-started"),
                    )
                }
                state.restartError?.let { error ->
                    RedBox(stringResource(R.string.codex_sync_restart_failed_title) + "\n" + error, Modifier.testTag("codex-import-restart-error"))
                }
                // `rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600`
                state.archiveError?.let { error ->
                    RedBox(error, Modifier.testTag("codex-import-archive-error"))
                }

                // `flex items-center justify-between gap-2`: the count at 12/16 in the hint colour, the two small buttons.
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = if (state.dialogSelection.size == 1) {
                            stringResource(R.string.codex_sync_selected_count_one)
                        } else {
                            stringResource(R.string.codex_sync_selected_count_many, state.dialogSelection.size)
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        modifier = Modifier.weight(1f).testTag("codex-import-selected-count"),
                    )
                    HapiButton(
                        label = stringResource(R.string.codex_sync_clear_all),
                        onClick = onClearSelection,
                        enabled = !pending && !loading && state.dialogSelection.isNotEmpty(),
                        variant = HapiButtonVariant.Secondary,
                        size = HapiButtonSize.Small,
                        modifier = Modifier.testTag("codex-import-clear-all"),
                    )
                    Spacer(Modifier.width(8.dp))
                    HapiButton(
                        label = stringResource(R.string.codex_sync_select_all),
                        onClick = onSelectAll,
                        enabled = !pending && !loading && workdirOptions.isNotEmpty(),
                        variant = HapiButtonVariant.Secondary,
                        size = HapiButtonSize.Small,
                        modifier = Modifier.testTag("codex-import-select-all"),
                    )
                }

                // Both controls only once there is a list (web `sessions.length > 0`): `block text-xs text-[var(--app-hint)]`,
                // the name (`mb-1 block`) 4px over the control.
                if (state.sessions.isNotEmpty()) {
                    Column(Modifier.fillMaxWidth()) {
                        Text(text = stringResource(R.string.codex_sync_cwd_filter), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                        Spacer(Modifier.height(4.dp))
                        WorkdirSelect(
                            selected = state.workdirFilter,
                            options = workdirOptions,
                            allLabel = stringResource(R.string.codex_sync_cwd_filter_all),
                            enabled = !pending && !loading && workdirOptions.isNotEmpty(),
                            onSelect = onWorkdirFilterChange,
                        )
                    }
                }
                if (state.sessions.isNotEmpty()) {
                    Column(Modifier.fillMaxWidth()) {
                        Text(text = stringResource(R.string.codex_sync_search), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                        Spacer(Modifier.height(4.dp))
                        // `h-8 w-full rounded-md border … px-2 text-xs focus:ring-2 focus:ring-[var(--app-link)]`
                        HapiTextField(
                            value = state.searchQuery,
                            onValueChange = onSearchQueryChange,
                            enabled = !pending && !loading,
                            placeholder = stringResource(R.string.codex_sync_search_hint),
                            label = stringResource(R.string.codex_sync_search),
                            tag = "codex-import-search",
                            onDone = {},
                            onEscape = {},
                            size = HapiTextFieldSize.Small,
                            focusRing = true,
                            modifier = Modifier.fillMaxWidth().height(32.dp),
                            cornerRadius = 6.dp,
                        )
                    }
                }

                // `max-h-[50vh] overflow-y-auto rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)]`
                val boxShape = RoundedCornerShape(8.dp)
                Box(
                    Modifier
                        .testTag("codex-import-list")
                        .fillMaxWidth()
                        .heightIn(max = halfWindow)
                        .clip(boxShape)
                        .background(tokens.bg)
                        .border(1.dp, tokens.border, boxShape)
                        .padding(1.dp),
                ) {
                    val emptyText = when {
                        loading -> stringResource(R.string.codex_sync_loading)
                        state.sessions.isEmpty() -> stringResource(R.string.codex_sync_empty)
                        filtered.isEmpty() -> stringResource(R.string.codex_sync_empty_for_workdir)
                        else -> null
                    }
                    if (emptyText != null) {
                        // `px-4 py-8 text-center text-sm text-[var(--app-hint)]`
                        Text(
                            text = emptyText,
                            style = MaterialTheme.typography.bodyMedium,
                            color = tokens.hint,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 32.dp).testTag("codex-import-empty"),
                        )
                    } else {
                        Column(Modifier.verticalScroll(rememberScrollState())) {
                            filtered.forEachIndexed { index, session ->
                                if (index > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(tokens.border))
                                CodexSessionRow(
                                    session = session,
                                    checked = session.id in state.dialogSelection,
                                    isCurrent = session.id == state.selectedSessionId,
                                    isImported = state.importedMarkers.containsKey(session.id),
                                    enabled = !pending && !loading,
                                    archiveMenuOpen = archiveMenuSessionId == session.id,
                                    onToggle = { onToggleSession(session.id) },
                                    onOpenArchiveMenu = { archiveMenuSessionId = session.id },
                                    onArchive = {
                                        archiveMenuSessionId = null
                                        onArchive(session.id)
                                    },
                                    onCloseArchiveMenu = { archiveMenuSessionId = null },
                                    dateFormat = dateFormat,
                                    index = index,
                                )
                            }
                        }
                    }
                }

                state.importError?.let { error ->
                    Text(text = error, style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600, modifier = Modifier.testTag("codex-import-error"))
                }

                // `mt-4 flex justify-end gap-2`: Cancel, and Import as a secondary button.
                Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    HapiButton(
                        label = stringResource(R.string.codex_sync_cancel),
                        onClick = onDismiss,
                        enabled = !pending && !state.restartingDesktop,
                        variant = HapiButtonVariant.Secondary,
                        modifier = Modifier.testTag("codex-import-cancel"),
                    )
                    HapiButton(
                        label = if (pending) stringResource(R.string.codex_sync_importing) else stringResource(R.string.codex_sync_import),
                        onClick = onConfirm,
                        enabled = !pending && !loading && state.dialogSelection.isNotEmpty(),
                        variant = HapiButtonVariant.Secondary,
                        modifier = Modifier.testTag("codex-import-confirm"),
                    )
                }
            }
        },
    )
}

/**
 * Chrome's select, `h-8 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] pl-2 text-xs text-[var(--app-fg)]`:
 * 32px tall with its hairline, the chosen name at 12/16 8px in, and the 16px chevron 12px from the end. It takes no
 * press while [enabled] is false, as the web's `disabled` select takes none (and is not dimmed there either).
 */
@Composable
private fun WorkdirSelect(
    selected: String,
    options: List<String>,
    allLabel: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    Box(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .testTag("codex-import-workdir")
                .fillMaxWidth()
                .height(32.dp)
                .clip(shape)
                .background(tokens.bg, shape)
                .border(1.dp, tokens.border, shape)
                .clickable(enabled = enabled, role = Role.DropdownList) { expanded = true }
                .padding(start = 8.dp, end = 40.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = if (selected == CodexImportLogic.ALL_WORKDIR_FILTER) allLabel else selected,
                style = MaterialTheme.typography.bodySmall,
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        Icon(
            imageVector = HapiIcons.ChevronDown,
            contentDescription = null,
            tint = tokens.fg,
            modifier = Modifier.align(Alignment.CenterEnd).padding(end = 12.dp).size(16.dp),
        )
        // P7c: the workdir filter is a centred choice dialog.
        if (expanded && enabled) {
            HapiChoiceDialog(onDismissRequest = { expanded = false }, tag = "codex-workdir-menu") {
                (listOf(CodexImportLogic.ALL_WORKDIR_FILTER) + options).forEach { option ->
                    HapiMenuItem(
                        text = { Text(if (option == CodexImportLogic.ALL_WORKDIR_FILTER) allLabel else option, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        onClick = {
                            expanded = false
                            onSelect(option)
                        },
                        checked = option == selected,
                    )
                }
            }
        }
    }
}

/**
 * One row of the list (web `div.relative.flex.cursor-pointer.items-start.gap-3.px-3.py-2`, a `divide-y` hairline
 * between rows). A tap toggles; a long press opens the archive menu over the row's top right corner (`absolute
 * right-3 top-3 min-w-36 … p-1`: Archive runs the parent action, Cancel only closes it).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun CodexSessionRow(
    session: CodexLocalSessionSummary,
    checked: Boolean,
    isCurrent: Boolean,
    isImported: Boolean,
    enabled: Boolean,
    archiveMenuOpen: Boolean,
    onToggle: () -> Unit,
    onOpenArchiveMenu: () -> Unit,
    onArchive: () -> Unit,
    onCloseArchiveMenu: () -> Unit,
    dateFormat: SimpleDateFormat,
    index: Int,
) {
    val tokens = MaterialTheme.hapiTokens
    // `text-[11px]` under the row's 16px line: 11/16.5.
    val smallLine = HapiTypography.wholeLines(TextStyle(fontSize = 11.sp, lineHeight = 16.5f.sp, letterSpacing = 0.sp))
    Box {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    enabled = enabled,
                    role = Role.Checkbox,
                    onClick = onToggle,
                    onLongClick = onOpenArchiveMenu,
                    onLongClickLabel = stringResource(R.string.codex_sync_archive_action),
                )
                .padding(horizontal = 12.dp, vertical = 8.dp)
                .testTag("codex-import-row"),
            verticalAlignment = Alignment.Top,
        ) {
            WebCheckbox(checked, Modifier.padding(top = 4.dp))
            Column(
                Modifier
                    .weight(1f)
                    .padding(start = 12.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                // `flex items-center gap-2`: the title takes what is left of the line, the pills keep their size.
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = session.title,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        color = tokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false).testTag("codex-import-row-title-$index"),
                    )
                    if (CodexImportLogic.isOriginal(session)) Pill(stringResource(R.string.codex_sync_original))
                    if (CodexImportLogic.isForked(session)) Pill(stringResource(R.string.codex_sync_fork))
                    if (isCurrent) Pill(stringResource(R.string.codex_sync_current))
                    if (isImported) Pill(stringResource(R.string.codex_sync_imported))
                }
                CodexImportLogic.previewOf(session).takeIf { it.isNotEmpty() }?.let { preview ->
                    Text(
                        text = preview,
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("codex-import-row-preview-$index"),
                    )
                }
                CodexImportLogic.cwdOf(session)?.let { cwd ->
                    // `mt-0.5 flex min-w-0 items-center gap-1 text-[11px]`, the path in a monospace face.
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(text = stringResource(R.string.codex_sync_cwd), style = smallLine, color = tokens.hint, maxLines = 1)
                        Text(
                            text = cwd,
                            style = smallLine.copy(fontFamily = FontFamily.Monospace),
                            color = tokens.hint,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false).testTag("codex-import-row-cwd-$index"),
                        )
                    }
                }
                Text(
                    text = dateFormat.format(Date(session.modifiedAt)),
                    style = smallLine,
                    color = tokens.hint,
                    maxLines = 1,
                    modifier = Modifier.testTag("codex-import-row-time-$index"),
                )
            }
        }

        if (archiveMenuOpen) {
            HapiMenuSurface(
                HapiMenuKind.View,
                // `min-w-36`: as wide as its longest item, and 144 at least — not as wide as the row it lies over.
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 12.dp, end = 12.dp)
                    .widthIn(min = 144.dp)
                    .width(IntrinsicSize.Max)
                    .testTag("codex-import-archive-menu"),
            ) {
                ArchiveMenuItem(stringResource(R.string.codex_sync_archive_action), hint = false, onClick = onArchive)
                ArchiveMenuItem(stringResource(R.string.codex_sync_cancel), hint = true, onClick = onCloseArchiveMenu)
            }
        }
    }
}

/**
 * An item of that menu (web `block w-full rounded px-3 py-2 text-left text-sm`): 36 tall, 12 at the sides, 4px corners —
 * not the 40px item of the app's own menus, which keeps 42 at its end for a mark. Archive is in the foreground colour,
 * Cancel in the hint colour, as the web has them.
 */
@Composable
private fun ArchiveMenuItem(text: String, hint: Boolean, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(4.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .height(36.dp)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text = text, style = MaterialTheme.typography.bodyMedium, color = if (hint) MaterialTheme.hapiTokens.hint else MaterialTheme.hapiTokens.fg)
    }
}

/** `shrink-0 rounded-full bg-[var(--app-secondary-bg)] px-2 py-0.5 text-[10px] text-[var(--app-hint)]`: 10/15 on the secondary ground, round. */
@Composable
private fun Pill(text: String) {
    Text(
        text = text,
        style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 15.sp, letterSpacing = 0.sp)),
        color = MaterialTheme.hapiTokens.hint,
        maxLines = 1,
        modifier = Modifier
            .clip(CircleShape)
            .background(MaterialTheme.hapiTokens.secondaryBg)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

/**
 * `rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600` — what the dialog says of a
 * failed archive. The web's border is outside its padding: the hairline takes a pixel of its own.
 */
@Composable
private fun RedBox(text: String, modifier: Modifier = Modifier) {
    val red = HapiPalette.red500
    Box(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(red.copy(alpha = 0.10f))
            .border(1.dp, red.copy(alpha = 0.30f), RoundedCornerShape(6.dp))
            .padding(1.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Text(text = text, style = MaterialTheme.typography.bodyMedium, color = HapiPalette.red600)
    }
}
