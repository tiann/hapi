package app.hapi.companion.feature.newsession

import android.text.format.DateFormat
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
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
import app.hapi.companion.ui.components.HapiBareSelect
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.HapiTextFieldSize
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapiTokens
import java.text.SimpleDateFormat
import java.util.Date
import app.hapi.protocol.wire.LocalSessionItem

/** What the create form shows of one flavor's history import: the strip, and the dialog when it is open. */
data class LocalImportSectionUi(
    /** The chosen session's title; null shows the description instead (web `selectedSession`). */
    val selectedTitle: String? = null,
    val loading: Boolean = false,
    val error: String? = null,
    val busy: Boolean = false,
    /** The dialog's state when it is open (web `isOpen`); null while it is closed. */
    val dialog: LocalImportUiState? = null,
    /** The flavor's words, as the dialog and the strip say them. */
    val words: LocalImportStrings? = null,
)

/**
 * The history-import strip of one flavor (web `LocalSessionImportActions`; Claude, Cursor, OpenCode and DSH
 * each wrap it with their own words): the form's [ImportStrip] with the flavor's title, the chosen session's
 * title or the description, Clear while something is chosen, and Choose history — which says it is scanning
 * and takes no press while a scan runs.
 */
@Composable
internal fun LocalImportActions(
    section: LocalImportSectionUi,
    words: LocalImportStrings,
    isDisabled: Boolean,
    onChooseHistory: () -> Unit,
    onClear: () -> Unit,
) {
    ImportStrip(
        title = words.inlineTitle,
        line = section.selectedTitle ?: words.inlineDescription,
        chooseLabel = if (section.loading) words.loading else words.inlineChoose,
        clearLabel = if (section.selectedTitle != null) words.inlineClear else null,
        enabled = !isDisabled,
        chooseEnabled = !isDisabled && !section.loading,
        onChoose = onChooseHistory,
        onClear = onClear,
        modifier = Modifier.fillMaxWidth().testTag("new-session-import"),
        error = section.error,
    )
}

/**
 * The one history-import dialog (web `LocalSessionImportDialog`, 388 wide on a 412 phone): a header at the
 * left — the title at 16/16 semibold and the description at 14/20 in the hint colour —, then 12px under it a
 * column whose parts are 12px apart: the amber warning where the flavor has one (6px corners, a hairline of
 * amber at 30% over amber at 10%, 12px in and 8 above and under, 12/16 in amber-700 — amber-300 in a dark
 * theme); the count beside Clear all and Select all (two small secondary buttons, 32px, 8px apart); once
 * there is a list, the directory — a bare select: 16/24 over a 16px chevron 12px from the end — and 8px
 * under it the search (36px, 6px corners, a hairline, 8px in); the rows in a box with 8px corners and a
 * hairline, at most half the window high and scrolled inside — 8px above and under and 12 at the sides of
 * each, a 16px checkbox 4px down beside three lines: the title at 14/20 medium with the "Imported" pill
 * (10px on the subtle ground, 6px at the sides and 2 above and under, 4px corners) after it, then the last
 * message, the cwd or the id at 12/16, then the date at 10/15, the two in the hint colour, a hairline
 * between rows; and Cancel and Import at the end. Pi wraps the same dialog (web `PiSessionImportDialog`):
 * its words add a red "Needs attention" after the pill where the local branch diverged or failed, and the
 * message count after the date.
 *
 * The web says what a bulk import came to in toasts over the dialog; the app's toasts are under a dialog
 * window, so a failure that keeps the dialog open is also said in it, in red under the rows.
 */
@Composable
fun LocalSessionImportDialog(
    dialog: LocalImportUiState,
    words: LocalImportStrings,
    onDismiss: () -> Unit,
    onToggle: (String) -> Unit,
    onSelectAll: () -> Unit,
    onClearSelection: () -> Unit,
    onDirectoryChange: (String) -> Unit,
    onQueryChange: (String) -> Unit,
    onConfirm: () -> Unit,
) {
    val directories = LocalImportLogic.directoryOptions(dialog.sessions)
    val filtered = LocalImportLogic.filterSessions(dialog.sessions, dialog.directory, dialog.query)
    val busy = dialog.importing
    val locale = LocalConfiguration.current.locales[0]
    // Web: `new Date(session.modifiedAt).toLocaleString()` — the numeric date and the time, in the locale's own order.
    val dateFormat = remember(locale) {
        SimpleDateFormat(DateFormat.getBestDateTimePattern(locale, "yMdHms"), locale)
    }
    // Web `max-h-[50vh]`: half the window, as the dialog's own window has it.
    val halfWindow = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() / 2 }
    val cancelLabel = stringResource(R.string.local_import_cancel)

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        // The web's dialog caps itself at `max-w-xl`: on a 412 phone it is the full `w-[calc(100vw-24px)]`, 388 wide.
        edgeInset = 12.dp,
        headerAlignStart = true,
        title = { Text(words.dialogTitle, Modifier.testTag("local-import-title")) },
        text = { Text(words.dialogDescription, Modifier.testTag("local-import-description")) },
        content = {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                words.concurrentWarning?.let { warning ->
                    val amber = HapiPalette.amber500
                    Text(
                        text = warning,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (MaterialTheme.hapiTokens.isDark) Amber300 else HapiPalette.amber700,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("local-import-warning")
                            .clip(RoundedCornerShape(6.dp))
                            .background(amber.copy(alpha = 0.10f))
                            .border(1.dp, amber.copy(alpha = 0.30f), RoundedCornerShape(6.dp))
                            // The web's border is outside its padding: the hairline takes a pixel of its own.
                            .padding(1.dp)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                }

                // `flex items-center justify-between text-xs text-[var(--app-hint)]`
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = (if (dialog.dialogSelection.size == 1) words.selectedCountOne else null) ?: words.selectedCount.format(dialog.dialogSelection.size),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapiTokens.hint,
                        modifier = Modifier.weight(1f).testTag("local-import-selected-count"),
                    )
                    HapiButton(
                        label = words.clearAll,
                        onClick = onClearSelection,
                        enabled = dialog.dialogSelection.isNotEmpty() && !busy,
                        variant = HapiButtonVariant.Secondary,
                        size = HapiButtonSize.Small,
                        modifier = Modifier.testTag("local-import-clear-all"),
                    )
                    Spacer(Modifier.width(8.dp))
                    HapiButton(
                        label = words.selectAll,
                        onClick = onSelectAll,
                        enabled = filtered.isNotEmpty() && !busy,
                        variant = HapiButtonVariant.Secondary,
                        size = HapiButtonSize.Small,
                        modifier = Modifier.testTag("local-import-select-all"),
                    )
                }

                // `grid gap-2 sm:grid-cols-2`: one column on a phone (under 640) — the directory, then the search.
                if (dialog.sessions.isNotEmpty()) {
                    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        HapiBareSelect(
                            selected = dialog.directory,
                            options = directories.map { it to it },
                            first = LocalImportLogic.ALL_DIRECTORIES to words.allDirectories,
                            enabled = !busy,
                            onSelect = onDirectoryChange,
                            tag = "local-import-directory",
                        )
                        HapiTextField(
                            value = dialog.query,
                            onValueChange = onQueryChange,
                            enabled = !busy,
                            placeholder = words.search,
                            label = words.search,
                            tag = "local-import-search",
                            onDone = {},
                            onEscape = {},
                            size = HapiTextFieldSize.Compact,
                            modifier = Modifier.fillMaxWidth().height(36.dp),
                            cornerRadius = 6.dp,
                        )
                    }
                }

                // `max-h-[50vh] overflow-y-auto rounded-lg border border-[var(--app-border)]`
                val boxShape = RoundedCornerShape(8.dp)
                Box(
                    Modifier
                        .testTag("local-import-list")
                        .fillMaxWidth()
                        .heightIn(max = halfWindow)
                        .clip(boxShape)
                        .background(MaterialTheme.hapiTokens.bg)
                        .border(1.dp, MaterialTheme.hapiTokens.border, boxShape)
                        .padding(1.dp),
                ) {
                    when {
                        dialog.loading || filtered.isEmpty() -> {
                            // `px-4 py-8 text-center text-sm text-[var(--app-hint)]`
                            Text(
                                text = if (dialog.loading) words.loading else words.empty,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.hapiTokens.hint,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 32.dp).testTag("local-import-empty"),
                            )
                        }
                        else -> Column(Modifier.verticalScroll(rememberScrollState())) {
                            filtered.forEachIndexed { index, session ->
                                if (index > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(MaterialTheme.hapiTokens.border))
                                LocalSessionRow(session, session.id in dialog.dialogSelection, enabled = !busy && !dialog.loading, words, dateFormat) { onToggle(session.id) }
                            }
                        }
                    }
                }

                dialog.notice?.let { notice ->
                    Text(
                        text = notice,
                        style = MaterialTheme.typography.bodySmall,
                        color = HapiPalette.red600,
                        modifier = Modifier.testTag("local-import-notice"),
                    )
                }

                // `flex justify-end gap-2`
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                    HapiButton(label = cancelLabel, onClick = onDismiss, enabled = !busy, variant = HapiButtonVariant.Secondary, modifier = Modifier.testTag("local-import-cancel"))
                    HapiButton(
                        label = if (busy) words.importing else words.confirm,
                        onClick = onConfirm,
                        enabled = !busy && !dialog.loading && dialog.dialogSelection.isNotEmpty(),
                        modifier = Modifier.testTag("local-import-confirm"),
                    )
                }
            }
        },
    )
}

/** One row of the list (web `label.flex.cursor-pointer.items-start.gap-3.px-3.py-2`). */
@Composable
private fun LocalSessionRow(
    session: LocalSessionItem,
    checked: Boolean,
    enabled: Boolean,
    words: LocalImportStrings,
    dateFormat: SimpleDateFormat,
    onToggle: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(value = checked, enabled = enabled, role = Role.Checkbox, onValueChange = { onToggle() })
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("local-import-row"),
        verticalAlignment = Alignment.Top,
    ) {
        WebCheckbox(checked, Modifier.padding(top = 4.dp))
        Column(
            Modifier
                .weight(1f)
                .padding(start = 12.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = session.title,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = tokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (session.hapiSessionId != null) {
                    Text(
                        text = words.imported,
                        // `text-[10px]` under the medium 14/20 line it lies in: 10/14.29 at that weight, and 2px above and under.
                        style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 14.3f.sp, fontWeight = FontWeight.Medium)),
                        color = tokens.hint,
                        maxLines = 1,
                        modifier = Modifier
                            .testTag("local-import-imported")
                            .clip(RoundedCornerShape(4.dp))
                            .background(tokens.subtleBg)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                // `labels.needsAttention ? <span className="text-[10px] text-red-600"> : null` — Pi alone has the label.
                if (words.needsAttention != null && (session.importState == "diverged" || session.importState == "failed")) {
                    Text(
                        text = words.needsAttention,
                        style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 14.3f.sp, fontWeight = FontWeight.Medium)),
                        color = HapiPalette.red600,
                        maxLines = 1,
                        modifier = Modifier.testTag("local-import-needs-attention"),
                    )
                }
            }
            Text(
                text = LocalImportLogic.previewOf(session),
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // ` · ${session.messageCount} ${labels.messages}` where the flavor has the word and a count came.
            Text(
                text = dateFormat.format(Date(session.modifiedAt)) +
                    (if (session.messageCount != null && words.messages != null) " · ${session.messageCount} ${words.messages}" else ""),
                // `text-[10px]` under the 16/24 the label inherits: 10/15.
                style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 15.sp, letterSpacing = 0.sp)),
                color = tokens.hint,
                maxLines = 1,
                modifier = Modifier.testTag("local-import-date"),
            )
        }
    }
}

/** Tailwind's `amber-300`, as Chrome resolves it (`oklch(0.879 0.169 91.605)`). */
private val Amber300 = Color(0xFFFFD230)

/**
 * Chrome's own checkbox at 16px text (`<input type="checkbox">` with the link colour as its accent, as the
 * web's row has it): a 16px box with 2px corners. Clear: a 1px ring in Chrome's mid grey (`#767676`; `#858585`
 * in a dark theme) round the canvas (Chrome's own dark grey in a dark theme). Ticked: filled with the accent,
 * with a tick 2.4px wide — a short arm from the left edge to a point two thirds of the way down, then a long
 * one to the top right corner — in white (the dark grey in a dark theme). Measured from Chrome at 3x
 * (2026-12-04): the arms' ends are at (3.4, 8.2) and (12.5, 3.4), their meeting point at (6.5, 9.9).
 */
@Composable
internal fun WebCheckbox(checked: Boolean, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val dark = tokens.isDark
    val tick = if (dark) Color(0xFF3B3B3B) else Color.White
    Canvas(modifier.size(16.dp).testTag("local-import-checkbox")) {
        val radius = CornerRadius(2.dp.toPx())
        val box = androidx.compose.ui.geometry.Size(16.dp.toPx(), 16.dp.toPx())
        if (checked) {
            drawRoundRect(color = tokens.link, size = box, cornerRadius = radius)
            val path = Path().apply {
                moveTo(3.4.dp.toPx(), 8.2.dp.toPx())
                lineTo(6.5.dp.toPx(), 9.9.dp.toPx())
                lineTo(12.5.dp.toPx(), 3.4.dp.toPx())
            }
            drawPath(path, tick, style = Stroke(width = 2.4.dp.toPx(), cap = StrokeCap.Butt, join = StrokeJoin.Miter))
        } else {
            drawRoundRect(color = if (dark) Color(0xFF3B3B3B) else tokens.bg, size = box, cornerRadius = radius)
            drawRoundRect(
                color = if (dark) Color(0xFF858585) else Color(0xFF767676),
                size = box,
                cornerRadius = radius,
                style = Stroke(1.dp.toPx()),
            )
        }
    }
}
