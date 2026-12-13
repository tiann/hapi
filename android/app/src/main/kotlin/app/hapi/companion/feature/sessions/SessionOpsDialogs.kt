package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupProperties
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiDialogError
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.FueCalloutCard
import app.hapi.companion.ui.components.FueCalloutPositionProvider
import app.hapi.companion.ui.components.FueCalloutTexts
import app.hapi.companion.ui.components.FueDot
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import app.hapi.data.api.ApiError
import app.hapi.data.api.isAttachedJobDeleteConflict
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Session-op confirmation dialogs (B-M3ce), shared by the session-list sheet
 * and the chat top-bar overflow menu. The rename and delete dialogs wait for
 * the answer of what they asked (web `RenameSessionDialog`,
 * `DeleteSessionDialog`): the button says the request is on its way, a
 * refusal is said inside the dialog, and it closes only when the hub did it.
 */

/** What the rename dialog could not do, and the web's one sentence for it. */
private enum class RenameFailure(val words: Int) {
    /** The hub refused the save (`dialog.rename.error`). */
    Save(R.string.sessions_rename_error),

    /** No title came back (`dialog.rename.generateError`). */
    Generate(R.string.sessions_rename_suggest_error),
}

/**
 * The rename dialog's padlock (web `RenameSessionDialog`'s inline svg): the
 * body and a shackle that is closed while the title is locked and ajar while
 * it is not — 24 to the view box, stroked 2 with round ends, drawn 20.
 */
private val TitleLockBody: String = "M6 11 h12 a2 2 0 0 1 2 2 v6 a2 2 0 0 1 -2 2 H6 a2 2 0 0 1 -2 -2 v-6 a2 2 0 0 1 2 -2 z"

private fun titleLockGlyph(name: String, shackle: String): ImageVector = ImageVector.Builder(
    name = name,
    defaultWidth = 20.dp,
    defaultHeight = 20.dp,
    viewportWidth = 24f,
    viewportHeight = 24f,
).apply {
    addPath(
        pathData = addPathNodes("$TitleLockBody $shackle"),
        fill = null,
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 2f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round,
    )
}.build()

/** The closed shackle: `M8 11V7a4 4 0 0 1 8 0v4`. */
private val TitleLockedGlyph: ImageVector by lazy { titleLockGlyph("HapiTitleLocked", "M8 11 V7 a4 4 0 0 1 8 0 v4") }

/** The ajar shackle: `M8 11V7a4 4 0 0 1 7.8-1`. */
private val TitleUnlockedGlyph: ImageVector by lazy { titleLockGlyph("HapiTitleUnlocked", "M8 11 V7 a4 4 0 0 1 7.8 -1") }

/**
 * Rename prompt (web `RenameSessionDialog`): the name in a field with the
 * title padlock at its end, and a footer with Cancel at the start of the row
 * and Save at its end — with "Generate" (outlined) before Save when the hub
 * suggests titles (capability `titleSuggestion`).
 *
 * It mirrors the web's save semantics: an **unedited** generated title saves
 * via [onConfirmGenerated] (the hub summary), while anything typed or edited
 * saves via [onConfirm] (a plain rename); an untouched name with the padlock
 * as it was closes without a request. The padlock alone ([onLockChange]) goes
 * as `titleLocked` when the name was left alone; a manual rename carries the
 * padlock's state with it; and a **cleared** name on a session with a custom
 * name saves `null` — the custom name goes, the hub unlocks, and the
 * conversation's own auto title shows again (the hint under the field says so).
 *
 * The dialog waits for the hub's answer (web `isPending`): while a save or a
 * generation is on its way Cancel is disabled, and Save reads "Saving…"
 * (the web's `isPending` is true for the suggestion's request as well). What
 * failed is said in the red block under the field — one sentence for a save
 * the hub refused (`dialog.rename.error`), one for a generation
 * (`dialog.rename.generateError`) — and the dialog stays, asking again. The
 * close button, back and a touch outside still close it, as on the web; of a
 * request that fails after that nothing is said, as on the web.
 *
 * @param initialTitleLocked `metadata.titleLocked` of the session (web `currentTitleLocked`).
 * @param hasCustomName The session carries a pinned custom name (`metadata.name`): a cleared field then means "drop it".
 * @param onConfirm Saves (web `onRename`): a string names the session with the padlock's state; `null` clears the custom name — the hub unlocks and the auto title returns. Throws when the hub refused.
 * @param onLockChange Saves the padlock alone, the name left as it is (web `onRename(undefined, titleLocked)`).
 * @param onConfirmGenerated Saves a generated title (web `onUpdateSummary`), with the padlock's state.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RenameSessionDialog(
    initialName: String,
    initialTitleLocked: Boolean = false,
    hasCustomName: Boolean = false,
    onConfirm: suspend (name: String?, titleLocked: Boolean) -> Unit,
    onLockChange: suspend (locked: Boolean) -> Unit,
    onDismiss: () -> Unit,
    onSuggestTitle: (suspend () -> String)? = null,
    onConfirmGenerated: (suspend (text: String, titleLocked: Boolean) -> Unit)? = null,
    /**
     * First-sighting acknowledgements (web `useFue('session-title-lock')`):
     * null — tests and previews without an app graph — draws no badge on the
     * padlock.
     */
    fuePrefs: FuePrefs? = null,
) {
    var name by remember { mutableStateOf(initialName) }
    var titleLocked by remember { mutableStateOf(initialTitleLocked) }
    // Web's draftSource: 'manual' | 'generated'. Typing flips generated → manual,
    // so an edited suggestion saves as a rename, an untouched one as the summary.
    var generatedDraft by remember { mutableStateOf(false) }
    // Web's draftEdited: anything typed into the field, including a clearing.
    var draftEdited by remember { mutableStateOf(false) }
    var generating by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<RenameFailure?>(null) }
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val busy = generating || saving
    // Cleared input on a custom-named session = drop the custom name and return the session
    // to its agent-generated title; Save stays usable for it, as on the web.
    val clearable = hasCustomName && draftEdited

    // The web's field is disabled from the moment the form is asked to work, so it loses the focus
    // (and the phone its keyboard): the ring and the caret go, and what failed is not behind the keys.
    fun leaveTheField() = focus.clearFocus()

    fun submit() {
        val trimmed = name.trim()
        if (busy) return
        val lockChanged = titleLocked != initialTitleLocked
        val untouchedTitle = !draftEdited && !generatedDraft
        val clearedCustom = clearable && trimmed.isEmpty()
        // Nothing to ask: the web closes without a request.
        if (untouchedTitle && !lockChanged || trimmed.isEmpty() && !clearedCustom) {
            onDismiss()
            return
        }
        leaveTheField()
        scope.launch {
            saving = true
            failure = null
            try {
                when {
                    clearedCustom -> onConfirm(null, false)
                    untouchedTitle && lockChanged -> onLockChange(titleLocked)
                    generatedDraft && onConfirmGenerated != null -> {
                        // The generated title flows through the summary fallback. On a
                        // custom-named session the pinned metadata.name would keep winning
                        // the title chain, so lift the pin first — the generated text
                        // becomes the visible title again.
                        if (hasCustomName) onConfirm(null, false)
                        onConfirmGenerated(trimmed, titleLocked)
                    }
                    else -> onConfirm(trimmed, titleLocked)
                }
                // Saved: the dialog goes, once the caller's action has run to its answer.
                onDismiss()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (refusal: Exception) {
                // Whatever the hub said of it, the web's is one sentence.
                failure = RenameFailure.Save
            } finally {
                saving = false
            }
        }
    }

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_rename_title)) },
        text = {
            // The web's form is `mt-4` — 16px under the title (10px more than the slot's 6) —
            // and its parts 16px apart (`gap-4`): the field, what failed, then the footer.
            Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Box(Modifier.fillMaxWidth()) {
                    // The web's form field: 16px of text in a 46px box, a ring in the button color while it has the focus,
                    // its last 48px kept free for the padlock.
                    HapiTextField(
                        value = name,
                        onValueChange = {
                            name = it.take(255)
                            generatedDraft = false
                            draftEdited = true
                        },
                        enabled = !busy,
                        placeholder = stringResource(R.string.sessions_rename_placeholder),
                        label = stringResource(R.string.sessions_rename_title),
                        tag = "rename-session-field",
                        onDone = { submit() },
                        onEscape = onDismiss,
                        modifier = Modifier.fillMaxWidth(),
                        maxLength = 255,
                        autoFocus = true,
                    )
                    Box(Modifier.matchParentSize()) {
                        // The web's padlock button: `absolute right-0 top-0 h-full w-11`, an `aria-pressed` toggle
                        // the hint color paints, its `title` (lock or unlock) a long-press tooltip here.
                        //
                        // First sighting (web `useFue('session-title-lock')`): a dot on the
                        // padlock until it is used, then one explainer — locked titles stop
                        // agent activity renaming them — dismissed for good.
                        val lockFue = rememberFue(FueFeature.SESSION_TITLE_LOCK, fuePrefs)
                        val lockLabel = stringResource(R.string.sessions_rename_title_lock)
                        val lockHint = stringResource(if (titleLocked) R.string.sessions_rename_unlock_title else R.string.sessions_rename_lock_title)
                        TooltipBox(
                            positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
                            tooltip = { PlainTooltip { Text(lockHint) } },
                            state = rememberTooltipState(),
                            modifier = Modifier.align(Alignment.CenterEnd),
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .fillMaxHeight()
                                    .width(44.dp)
                                    .clip(RoundedCornerShape(topEnd = 8.dp, bottomEnd = 8.dp))
                                    .toggleable(
                                        value = titleLocked,
                                        enabled = !busy,
                                        role = Role.Button,
                                        onValueChange = {
                                            // The first use is what the explainer introduces;
                                            // the lock itself flips either way.
                                            lockFue.engage()
                                            titleLocked = it
                                        },
                                    )
                                    .semantics { contentDescription = lockLabel }
                                    .testTag("rename-session-lock"),
                            ) {
                                Icon(
                                    imageVector = if (titleLocked) TitleLockedGlyph else TitleUnlockedGlyph,
                                    contentDescription = null,
                                    tint = MaterialTheme.hapi.hint,
                                    modifier = Modifier.size(20.dp),
                                )
                                if (lockFue.status != FueStatus.ACKNOWLEDGED) {
                                    FueDot(
                                        label = stringResource(R.string.fue_new_feature_dot),
                                        pulsing = lockFue.status == FueStatus.UNSEEN,
                                        modifier = Modifier.align(Alignment.TopEnd),
                                    )
                                }
                            }
                        }
                        if (lockFue.status == FueStatus.ENGAGING) {
                            // Portalled out of the dialog's field, as the web's callout is
                            // portalled to `document.body`: the field clips, the explainer
                            // must not be.
                            Popup(
                                popupPositionProvider = FueCalloutPositionProvider(),
                                onDismissRequest = lockFue.acknowledge,
                                properties = PopupProperties(focusable = false),
                            ) {
                                FueCalloutCard(
                                    texts = FueCalloutTexts(
                                        title = stringResource(R.string.sessions_rename_title_lock_fue_title),
                                        body = stringResource(R.string.sessions_rename_title_lock_fue_body),
                                        dismissLabel = stringResource(R.string.fue_got_it),
                                        closeLabel = stringResource(R.string.fue_close_aria_label),
                                        onDismiss = lockFue.acknowledge,
                                    ),
                                    tag = "fue-callout-title-lock",
                                )
                            }
                        }
                    }
                }
                failure?.let { HapiDialogError(stringResource(it.words)) }
                // Web `dialog.rename.clearHint`: a cleared field on a custom-named session says what Save will do.
                if (clearable && name.isBlank() && failure == null) {
                    Text(
                        text = stringResource(R.string.sessions_rename_clear_hint),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                }
            }
        },
        confirmButton = {},
        // The web's footer: Cancel at the start of the row; Generate (outlined) and Save at its end.
        footer = {
            // The start of the row: the button takes what its label needs, inside the free space.
            Box(Modifier.weight(1f)) {
                HapiDialogDismissButton(stringResource(R.string.sessions_cancel), onClick = onDismiss, enabled = !busy)
            }
            if (onSuggestTitle != null) {
                HapiButton(
                    label = stringResource(if (generating) R.string.sessions_rename_suggesting else R.string.sessions_rename_suggest),
                    onClick = {
                        if (busy) return@HapiButton
                        leaveTheField()
                        scope.launch {
                            generating = true
                            failure = null
                            try {
                                val suggested = onSuggestTitle().trim()
                                if (suggested.isEmpty()) {
                                    failure = RenameFailure.Generate
                                } else {
                                    name = suggested.take(255)
                                    generatedDraft = true
                                }
                            } catch (cancellation: CancellationException) {
                                throw cancellation
                            } catch (refusal: Exception) {
                                failure = RenameFailure.Generate
                            } finally {
                                generating = false
                            }
                        }
                    },
                    enabled = !busy,
                    variant = HapiButtonVariant.Outline,
                )
            }
            // Web: `disabled={busy || (!name.trim() && !(hasCustomName && draftEdited))}`.
            HapiDialogConfirmButton(
                stringResource(if (saving) R.string.sessions_rename_saving else R.string.sessions_action_rename_save),
                onClick = { submit() },
                enabled = (name.isNotBlank() || clearable) && !busy,
            )
        },
    )
}

/**
 * Web `ArchiveSessionDialog`: ask before taking the conversation away, then
 * wait for both the session request and any linked bot archive. Losing the
 * connection is progress, not the hub's confirmation that cleanup finished.
 */
@Composable
internal fun ArchiveSessionDialog(
    sessionTitle: String,
    active: Boolean,
    botName: String?,
    /** Runs in the ViewModel's scope and reports a session failure to the app's failure dialog. */
    onConfirm: suspend () -> Unit,
    onDismiss: () -> Unit,
) {
    var pending by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val cleaning = pending && !active
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_archive_title)) },
        text = {
            val description = when {
                cleaning -> stringResource(R.string.sessions_archive_cleaning_message)
                pending -> stringResource(R.string.sessions_archive_pending_message)
                else -> {
                    val asking = stringResource(R.string.sessions_archive_message, sessionTitle)
                    if (botName != null) "$asking " + stringResource(R.string.sessions_bot_home_archive_warning, botName)
                    else asking
                }
            }
            Box(Modifier.padding(top = 8.dp)) {
                Text(description, style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start))
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(
                    when {
                        cleaning -> R.string.sessions_archive_cleaning
                        pending -> R.string.sessions_archive_pending
                        else -> R.string.sessions_action_archive
                    },
                ),
                onClick = {
                    if (pending) return@HapiDialogConfirmButton
                    pending = true
                    scope.launch {
                        try {
                            onConfirm()
                            onDismiss()
                        } finally {
                            pending = false
                        }
                    }
                },
                enabled = !pending,
                variant = HapiButtonVariant.Destructive,
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(if (pending) R.string.dialog_close else R.string.sessions_cancel),
                onClick = onDismiss,
            )
        },
    )
}

/**
 * Delete confirmation — destructive and irreversible on the hub.
 *
 * Web `SessionHeader` also warns about the scratchlist entries that will go
 * with the session. Both the header and the list warn about a running attached
 * job before allowing a confirm to clear it; bot ownership is mentioned last.
 *
 * While the request runs, Delete reads “Deleting…” and both buttons are
 * disabled. An error appears below the description and leaves the dialog open
 * for another confirmation. The close button, back and a touch outside still
 * dismiss it, as on the web.
 *
 * A 409 `attached_job_running` names the job that got in the way, and that is
 * the whole answer: the hub refuses over a row that is **live** by the read that
 * produced the refusal, so there is no stale record to offer here and nothing is
 * cleared on the way in or after. The refusal's `job` becomes the red block's
 * sentence (web `dialog.delete.liveMeter`), and the operator either waits for it
 * or stops it. (The hub used to send `canClearStale` on this refusal and both
 * dialogs branched on it; it could only ever be `false` — 2026-12-11 audit, B.
 * What *is* clearable is the restart plan's stale meters, in [RestartSessionsDialog],
 * and `GET /sessions/:id/jobs`'s `primaryState` is where that question is asked.)
 *
 * While an archive of this same session is still on its way (web
 * `isArchiving` over `sessionArchiveMutationKey`), Delete cannot be confirmed:
 * the button reads "Waiting for archive to finish…" and stands disabled, and
 * the description says archiving is still in progress — deleting under a
 * running archive races the two requests on the hub. It clears with the
 * archive's own answer, refusal included.
 *
 * @param sessionId The session this prompt is about, looked up in [archiveInFlight] (web `props.sessionId`).
 * @param archiveInFlight Sessions whose archive has not been answered yet (web `useIsMutating` over the session's archive key); empty keeps the prompt as it was.
 */
@Composable
fun DeleteSessionDialog(
    sessionTitle: String,
    /** Deletes; throws when the hub refused (web `DeleteSessionDialog`'s `onConfirm`). */
    onConfirm: suspend () -> Unit,
    onDismiss: () -> Unit,
    scratchlistCount: Int = 0,
    botName: String? = null,
    /**
     * The row's job is **still reporting** — the list row's own verdict
     * (`SessionSummary.jobState(nowMs) == live`): the hub's answer when the list
     * asked for it (`?jobStates=true`) and the shared protocol predicate
     * otherwise, aged on the hub's clock. The hub refuses `DELETE /sessions/:id`
     * for it, so the copy warns instead of promising to clear it (web
     * `dialog.delete.attachedJob`). A `running` row past the stale window is
     * work the hub treats as a leftover and passes on — the copy stays plain, as
     * on the web.
     */
    hasLiveAttachedJob: Boolean = false,
    sessionId: String = "",
    archiveInFlight: Set<String> = emptySet(),
) {
    var pending by remember { mutableStateOf(false) }
    var refusal by remember { mutableStateOf<DialogRefusal?>(null) }
    val scope = rememberCoroutineScope()
    // Web `isArchiving`: this session's archive is still on its way, so a delete
    // confirmed now would race it on the hub.
    val isArchiving = sessionId.isNotEmpty() && sessionId in archiveInFlight

    val said = refusal
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_delete_title)) },
        text = {
            val base = stringResource(R.string.sessions_delete_message, sessionTitle)
            // Web uses the singular sentence for exactly one entry, even in Russian.
            val scratchlistWarning = when {
                scratchlistCount == 1 -> stringResource(R.string.sessions_delete_scratchlist_one)
                scratchlistCount > 1 -> stringResource(R.string.sessions_delete_scratchlist_other, scratchlistCount.toString())
                else -> null
            }
            val jobWarning = if (hasLiveAttachedJob) stringResource(R.string.sessions_delete_attached_job) else null
            val botWarning = botName?.let { stringResource(R.string.sessions_bot_home_delete_warning, it) }
            // Web: `isArchiving ? t('dialog.delete.waitingForArchiveDescription') : props.description`.
            val description = if (isArchiving) {
                stringResource(R.string.sessions_delete_waiting_for_archive_description)
            } else {
                listOfNotNull(base, scratchlistWarning, jobWarning, botWarning).joinToString(" ")
            }
            // The web's description sits 8px under the title and reads from the left.
            Box(Modifier.padding(top = 8.dp)) {
                Text(
                    text = description,
                    style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start),
                )
            }
        },
        // The web's `mt-3`: what the dialog says of a refusal, 12px under its description
        // (the slot's own 12; the buttons follow 16px under, as ever).
        content = if (said == null) {
            null
        } else {
            { HapiDialogError(said.words()) }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                // Web: `isArchiving ? 'dialog.delete.waitingForArchive' :
                // 'dialog.delete.confirm'` (and `confirming` while it is out).
                stringResource(
                    when {
                        isArchiving -> R.string.sessions_delete_waiting_for_archive
                        pending -> R.string.sessions_delete_pending
                        else -> R.string.sessions_action_delete
                    },
                ),
                onClick = {
                    if (pending || isArchiving) return@HapiDialogConfirmButton
                    pending = true
                    refusal = null
                    scope.launch {
                        try {
                            onConfirm()
                            // Deleted: the dialog goes.
                            onDismiss()
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (error: Exception) {
                            // Both Web entry points format the conflict before it reaches the
                            // confirm dialog, even when the 409 includes the job's label. The
                            // refusal names a *live* meter: the sentence says which one, and
                            // nothing here clears it (2026-12-11 audit, B).
                            refusal = if (isAttachedJobDeleteConflict(error)) {
                                DialogRefusal.AttachedJobConflict
                            } else {
                                deleteRefusal(error)
                            }
                        } finally {
                            pending = false
                        }
                    }
                },
                // Web `isConfirmDisabled={isArchiving}` (its `isPending` is the
                // delete's own, and never true while waiting for an archive).
                enabled = !pending && !isArchiving,
                variant = HapiButtonVariant.Destructive,
            )
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.sessions_cancel), onClick = onDismiss, enabled = !pending)
        },
    )
}

/**
 * Mark-all-read confirmation — local device state, but irreversible in the
 * "unread markers are gone" sense, so it shares the confirm-dialog pattern
 * with the destructive ops (web parity).
 */
@Composable
fun MarkAllReadDialog(
    count: Int,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_mark_all_read_title)) },
        text = {
            Text(stringResource(R.string.sessions_mark_all_read_description, count))
        },
        // The web's plain confirm dialog: both buttons secondary.
        confirmButton = {
            HapiDialogConfirmButton(stringResource(R.string.sessions_mark_all_read_confirm), onClick = onConfirm, variant = HapiButtonVariant.Secondary)
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.sessions_cancel), onClick = onDismiss)
        },
    )
}

// -------------------------------------------------------------- previews --

@Preview
@Composable
private fun RenameSessionDialogPreview() {
    HapiTheme {
        RenameSessionDialog(initialName = "Fixture sweep", onConfirm = { _, _ -> }, onLockChange = {}, onDismiss = {})
    }
}

@Preview
@Composable
private fun RenameSessionDialogRefusedPreview() {
    HapiTheme {
        RenameSessionDialog(
            initialName = "Fixture sweep",
            initialTitleLocked = true,
            hasCustomName = true,
            onConfirm = { _, _ -> throw IllegalStateException("refused") },
            onLockChange = {},
            onDismiss = {},
            onSuggestTitle = { "A swept fixture" },
        )
    }
}

@Preview
@Composable
private fun DeleteSessionDialogPreview() {
    HapiTheme {
        DeleteSessionDialog(sessionTitle = "Fixture sweep", onConfirm = {}, onDismiss = {})
    }
}

@Preview
@Composable
private fun DeleteSessionDialogWithScratchlistPreview() {
    HapiTheme {
        DeleteSessionDialog(sessionTitle = "Fixture sweep", scratchlistCount = 3, onConfirm = {}, onDismiss = {})
    }
}

@Preview
@Composable
private fun DeleteSessionDialogLiveJobPreview() {
    HapiTheme {
        DeleteSessionDialog(
            sessionTitle = "Fixture sweep",
            onConfirm = {
                // The hub's refusal over a meter that is still reporting: the prompt names the
                // conflict and leaves the delete to try again once the work is done.
                throw ApiError(
                    409,
                    code = "attached_job_running",
                    body = """{"job":{"key":"import","label":"Nightly import","heartbeatAt":1,"startedAt":1,"updatedAt":1}}""",
                )
            },
            onDismiss = {},
        )
    }
}

@Preview
@Composable
private fun MarkAllReadDialogPreview() {
    HapiTheme {
        MarkAllReadDialog(count = 3, onConfirm = {}, onDismiss = {})
    }
}
