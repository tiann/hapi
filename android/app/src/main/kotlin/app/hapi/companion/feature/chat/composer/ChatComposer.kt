package app.hapi.companion.feature.chat.composer

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.settings.ComposerToolbarItemId
import app.hapi.companion.feature.settings.ComposerToolbarLayoutMode
import app.hapi.companion.ui.components.HapiActionMenu
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import app.hapi.companion.ui.components.HapiActionMenuRow
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.companion.ui.components.rememberSpinnerTurns
import app.hapi.companion.ui.components.softShadow
import app.hapi.companion.feature.chat.LocalComposerSendError
import app.hapi.companion.feature.chat.sendErrorRing
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentUi
import app.hapi.companion.feature.chat.attachments.rememberChipThumbnail
import app.hapi.companion.feature.settings.ComposerEnterBehavior
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiNoteGlyph
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SkillSummary
import app.hapi.protocol.wire.SlashCommand
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.FuePrefs
import app.hapi.companion.feature.sessions.FueState
import app.hapi.companion.feature.sessions.FueStatus
import app.hapi.companion.feature.sessions.rememberFue
import app.hapi.companion.ui.components.FueCalloutCard
import app.hapi.companion.ui.components.FueCalloutPopup
import app.hapi.companion.ui.components.FueCalloutTexts
import app.hapi.companion.ui.components.FueDot
import kotlinx.coroutines.delay
import app.hapi.companion.feature.chat.tasks.TaskPickerBridge
import app.hapi.companion.feature.chat.tasks.TaskDraftsHolder
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.SoftwareKeyboardController
import androidx.core.view.WindowInsetsCompat
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties



/**
 * The chat input card (B-M3a, extended in B-M3ce/B-M3f/B-M16b): attachments and the
 * multiline text field grow above a fixed bottom action row. The trailing
 * primary action is the web's `UnifiedButton` (`ComposerButtons.tsx`), in its
 * order: a spinner while a send leaves, while dictation starts or transcribes
 * (Send waits — web `transcribingRef`); a Stop that ends a recording take
 * into the composer while one runs; the amber park button in scratchlist
 * mode; Send with a draft (long-press offers "Send & steer" during a turn;
 * Ctrl/⌘+Enter sends from a hardware keyboard with the same gate); the
 * microphone with an empty draft when dictation is wired; else a disabled
 * Send. While a take records, and the tray / a schedule / scratchlist mode
 * do not stand in the way, a round Send sits beside it (web
 * `dictationCanDirectSend`): that one ends the take and sends the draft
 * joined with the transcript as one message ([onDictationSend]). Slash /
 * mention suggestions stay outside so the popup cannot be clipped by the
 * rounded surface.
 *
 * The card is the web composer's (`HappyComposer.tsx` + `ComposerButtons.tsx`
 * on a phone): the line above it (`ComposerStatusBar`), the text, then a row
 * of 32px round buttons — attach, the session's settings, the scratchlist
 * mode, schedule, abort — with the dictation button at the row's end (Android's
 * own; the web puts its dictation button there too) and the primary block
 * filling the card's right side. Files, the outline and the rest are reached
 * from the header (web `SessionHeader`); `onOpenFiles` / `onOpenScratchlist`
 * / `onParkDraft` stay as parameters for the callers that still pass them.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ChatComposer(
    state: ComposerUiState,
    /** One native edit report: segments, mirror selection, and the current external generation. */
    onTextChange: (ComposerInputValue) -> Unit,
    onSend: () -> Unit,
    onSendSteer: () -> Unit,
    onAbort: () -> Unit,
    modifier: Modifier = Modifier,
    attachments: List<ComposerAttachmentUi> = emptyList(),
    onAddAttachment: (() -> Unit)? = null,
    onAttachmentRetry: (String) -> Unit = {},
    onAttachmentRemove: (String) -> Unit = {},
    /** Drag-to-reorder (web `SortableComposerAttachments`): from → to index. */
    onAttachmentMove: (Int, Int) -> Unit = { _, _ -> },
    /** null ⇒ no clipboard paste interception (previews); true ⇒ chips added. */
    onPasteFromClipboard: (() -> Boolean)? = null,
    slashSuggestions: List<SlashCommand> = emptyList(),
    onSlashCommandSelected: (SlashCommand) -> ComposerInputValue? = { null },
    /** `$` skills menu (web `getSkillSuggestions`); empty hides it. */
    skillSuggestions: List<SkillSummary> = emptyList(),
    onSkillSelected: (SkillSummary) -> ComposerInputValue? = { null },
    /** `@word` mention rows (B-M16a); rendered when the slash dropdown is empty. */
    mentionSuggestions: List<MentionSuggestion> = emptyList(),
    onMentionSelected: (MentionSuggestion) -> ComposerInputValue? = { null },
    /**
     * The mention list's own action row ("Inactive sessions", P6q): picking it
     * folds or unfolds the inactive half instead of inserting anything (web
     * `suggestion.action.onSelect`). Without a handler the row still shows —
     * it reports its state — but tapping it does nothing.
     */
    onMentionAction: () -> Unit = {},
    /**
     * Pending scheduled-send pick (B-M16b); non-null tints the clock, shows the
     * "Scheduled · …" capsule (its × clears the pick), disables the attach
     * button (web `hasSchedule`) and makes the next Send resolve
     * `scheduledAt` at the send instant.
     */
    pendingSchedule: PendingSchedule? = null,
    onScheduleSelected: (PendingSchedule) -> Unit = {},
    onClearSchedule: () -> Unit = {},
    /** The clock panel's Repeat and Queue modes, which make a task (web `tasks`); null ⇒ the scheduled send only. */
    tasks: TaskPickerBridge? = null,
    /** What those two forms have typed; kept while the chat is open, so closing the panel loses nothing. */
    taskDrafts: TaskDraftsHolder = remember { TaskDraftsHolder() },
    /**
     * How much of the window the keyboard covers, as the page knows it before it spends that inset
     * on its padding; the clock panel keeps clear of it. 0 when no keyboard is up.
     */
    keyboardHeight: Dp = 0.dp,
    /** null ⇒ dictation unavailable (no controller wired) — mic button hidden. */
    dictation: DictationState? = null,
    /** The hub connection, for the status line above the card (web `StatusBar`). */
    connected: Boolean = true,
    /** The rest of that line: what the session is doing, its context meter and its settings. */
    status: ComposerStatus = ComposerStatus(),
    /**
     * Something between that line and the card (web: the composer's line about
     * a send it could not make stands there, `composer-send-error` under the
     * `StatusBar` and 8 above the card).
     */
    aboveCard: (@Composable () -> Unit)? = null,
    /** Told the card's height in pixels whenever it changes (the conversation floats the goal-mode banner just above it). */
    onCardHeightChanged: ((Int) -> Unit)? = null,
    /** Taps on the context meter; null leaves it inert. */
    onContextClick: (() -> Unit)? = null,
    /** Taps on the permission-mode label; null leaves it inert. */
    onPermissionClick: (() -> Unit)? = null,
    onDictationToggle: () -> Unit = {},
    onDictationCancel: () -> Unit = {},
    /**
     * The round Send beside the primary while a take records (web
     * `handleSend`'s `stopAndSend` branch): the screen reads the draft,
     * clears the composer and ends the take with that text owed to the
     * message. Rendered only while it can run — see [dictationDirectSendEligible].
     */
    onDictationSend: () -> Unit = {},
    /** null ⇒ Files quick action hidden (tests / previews). */
    onOpenFiles: (() -> Unit)? = null,
    /** null ⇒ Scratchlist quick action hidden (feature off / tests). */
    onOpenScratchlist: (() -> Unit)? = null,
    /** null ⇒ Park quick action hidden (scratchlist off or empty draft). */
    onParkDraft: (() -> Unit)? = null,
    /** Scratchlist entry count for the mode-toggle badge; 0 hides it. */
    scratchlistCount: Int = 0,
    /** null ⇒ the scratchlist mode toggle is hidden (no store wired). */
    onToggleScratchlist: (() -> Unit)? = null,
    /** null ⇒ no settings button in the toolbar (tests / previews). */
    onOpenSettings: (() -> Unit)? = null,
    /**
     * The toolbar's `model` pill (web `ComposerButtons`'s `modelValueLabel`,
     * `aria-label` the label itself): the session's current model, tapping
     * into the rows that change it (the settings sheet). Null ⇒ the pill is
     * not drawn — a flavor whose model list the sheet does not have.
     */
    modelValueLabel: String? = null,
    /** Where the model pill leads; null ⇒ no pill even when a label is known. */
    onModelValueClick: (() -> Unit)? = null,
    /** The same pair for `effort` (web `effortValueLabel`, `onEffortValueToggle`). */
    effortValueLabel: String? = null,
    onEffortValueClick: (() -> Unit)? = null,
    /**
     * The `fast` item (web `onFastModeToggle` with `fastModeEnabled` as its
     * `aria-pressed`): the codex service tier as one button. Null callback ⇒
     * no pill (a flavor without the tier).
     */
    fastModeEnabled: Boolean = false,
    onFastModeToggle: (() -> Unit)? = null,
    /**
     * The `voiceMic` item (web `voiceMicMuted` / `onVoiceMicToggle`): null ⇒
     * no button. The web draws it only while a voice session is connected,
     * which is what null says here too.
     */
    voiceMicMuted: Boolean? = null,
    onVoiceMicToggle: (() -> Unit)? = null,
    /**
     * The voice call's live state (web `UnifiedButton`'s `voiceStatus`), null
     * while there is none: connecting turns the primary into the spinner the
     * call answers with, connected into its Stop, and either one's tap ends the
     * call — the same toggle the toolbar's mic runs. A draft still owns Send
     * (web `handleClick`'s `hasText` branch is the order but the send keeps its
     * key here): see [composerPrimaryFace].
     */
    voiceCall: ComposerVoiceCall? = null,
    /** Where a live call's primary tap goes (web `onVoiceToggle`); null leaves the face inert. */
    onVoiceCallToggle: (() -> Unit)? = null,
    /**
     * The session's interactive terminal (web `TerminalButton`, the toolbar's
     * `terminal` item). null ⇒ no button: the screen only offers it on an
     * active session whose host reports the capability (web
     * `showTerminalButton`).
     */
    onOpenTerminal: (() -> Unit)? = null,
    /**
     * First-sighting acknowledgements (web `useFue`): the composer's three
     * badges — `@`-mentions, the scratchlist switch and the terminal entry.
     * Null (tests / previews without an app graph) draws no badges and never
     * writes a store.
     */
    fuePrefs: FuePrefs? = null,
    /** Read the authoritative document after Send; avoids waiting for a combined UI state echo. */
    currentInput: (() -> ComposerInputValue)? = null,
) {
    val inputHandle = remember { AtomicMentionInputHandle() }
    val inputValue = state.input ?: ComposerInputValue(
        ComposerSegments.fromSerialized(state.text, state.caretPosition.takeIf { it >= 0 }?.let { ComposerSelection(it) }),
        generation = -1, // static specimens and previews have no VM generation
    )
    // Schedule panel toggle (B-M16b); opens fresh in the Relative tab each
    // time because the picker composes only while open (web remounts too).
    var schedulePickerOpen by remember { mutableStateOf(false) }
    val hasSchedule = pendingSchedule != null
    // An open panel stays interactive while the tray fills (the clock button
    // alone only disables the *entry*): every pick in it would arm the
    // illegal schedule+attachments combo, so the panel closes the moment a
    // chip appears. The ViewModel rejects the transition regardless — this
    // keeps the UI from offering it.
    LaunchedEffect(attachments.isNotEmpty()) {
        if (attachments.isNotEmpty()) schedulePickerOpen = false
    }
    // What the clock panel may take: the window less the status bar, the header (64), the status line and the
    // card with the strip's own margins (130), the keyboard, and 12 over it.
    // (The keyboard's height is the page's to give: it spends the keyboard's inset on its own padding.)
    val density = LocalDensity.current
    val view = LocalView.current
    val windowHeight = with(density) { view.height.toDp() }
    val bars = WindowInsetsCompat.toWindowInsetsCompat(view.rootWindowInsets).getInsets(WindowInsetsCompat.Type.systemBars())
    val panelMaxHeight = windowHeight - with(density) { (bars.top + bars.bottom).toDp() } - keyboardHeight - 206.dp
    val gate = composerSendGate(state, attachments)
    val recording = dictation as? DictationState.Recording
    val dictationBusy = dictation is DictationState.Starting || dictation is DictationState.Transcribing
    // Web `dictationCanDirectSend` (`dictationDirectSendEligible`): the round
    // Send shows only while tapping it runs the stop-and-send path.
    val dictationCanDirectSend = dictation != null && dictationDirectSendEligible(
        recording = recording != null,
        hasAttachments = attachments.isNotEmpty(),
        hasSchedule = pendingSchedule != null,
        routesToScratchlist = state.routesToScratchlist,
    )
    /** Web `handleSend`'s stop-and-send: the draft as it stands is the message's first part. */
    fun dictateSend() {
        // Web `controlsDisabled` on the round Send: a send leaving or a share importing owns the composer.
        if (state.isSending || state.isImportingShare) return
        inputHandle.flushForSend()
        onDictationSend()
        inputHandle.adopt(currentInput?.invoke())
    }
    fun submit(steer: Boolean = false) {
        // Web `handleSend`: a take in flight owns Send. One transcribing swallows it
        // (`stop`: `if (transcribingRef.current) return`); one recording ends into a
        // send when the path is clear and the intent is default, else into the composer.
        if (dictationBusy) return
        if (recording != null) {
            if (dictationCanDirectSend && !steer) dictateSend() else onDictationToggle()
            return
        }
        inputHandle.flushForSend()
        if (steer) onSendSteer() else onSend()
        inputHandle.adopt(currentInput?.invoke())
    }
    val composerSurface = MaterialTheme.hapi.composerSurface
    // Web `isExpanded` (`HappyComposer.tsx:2652`): the strip becomes a full-screen
    // editor over the conversation — its status line on top, the editor filling
    // what is left, the toolbar under it. The toolbar's own expand button
    // (`ComposerToolbarItemId.EXPAND`, web `ComposerExpandButton`) is what turns it
    // on and off; back and Escape close it too, as on the web.
    var isExpanded by rememberSaveable { mutableStateOf(false) }
    val keyboard = LocalSoftwareKeyboardController.current

    // A tap on "expand" is a request to type: the editor takes focus once it is
    // up. The platform view is created during layout, so the ask waits two
    // frames (the list's own precedent, `SessionListScreen`).
    LaunchedEffect(isExpanded) {
        if (!isExpanded) return@LaunchedEffect
        withFrameNanos { }
        withFrameNanos { }
        requestComposerFocus(inputHandle, keyboard)
    }

    /**
     * The strip itself — the suggestion rows, the status line and the card with its
     * editor, toolbar and primary action — drawn in place on the conversation, or
     * filling the window while [expanded]. The same card, the same editor and the
     * same buttons in both presentations: only the room they are given changes
     * (web's `shellClassName` / `innerClassName` / `editorClassName`).
     */
    @Composable
    fun ComposerStrip(expanded: Boolean) {
        // First sighting (web `useFue`): the three composer features that
        // advertise themselves — `@`-mentions, the scratchlist switch and the
        // terminal entry. The composer itself is the mention affordance, so its
        // explainer opens as soon as the field is live (web: "Composer itself is
        // the affordance"); a dot there would claim the caret's corner, so the
        // explainer is the whole badge for that one.
        val mentionFue = rememberFue(FueFeature.RICH_COMPOSER_MENTIONS, fuePrefs)
        LaunchedEffect(Unit) { mentionFue.engage() }
        val scratchlistFue = rememberFue(FueFeature.SCRATCHLIST_TOGGLE, fuePrefs)
        val terminalFue = rememberFue(FueFeature.COMPOSER_TERMINAL_TO_AGENT, fuePrefs)
        // Opaque strip, deliberately not a Surface: Surface clips its content, which
        // cut the card's and popups' soft shadows into a hard top edge.
        Box(
            modifier = (if (expanded) Modifier.fillMaxSize() else modifier.fillMaxWidth())
                .background(MaterialTheme.colorScheme.background),
        ) {
            // web: the card sits in `pt-2 pb-3 px-3`.
            Column(
                modifier = if (expanded) {
                    // Web's expanded shell: the strip owns the window, its padding
                    // inside the safe area (the dialog around it supplies that).
                    Modifier.fillMaxSize().padding(top = 8.dp, bottom = 12.dp)
                } else {
                    Modifier.padding(top = 8.dp, bottom = 12.dp)
                },
            ) {
                if (slashSuggestions.isNotEmpty()) {
                    SlashCommandDropdown(
                        suggestions = slashSuggestions,
                        onSelect = { inputHandle.adopt(onSlashCommandSelected(it)) },
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                }
                if (schedulePickerOpen) {
                    ScheduleTimePicker(
                        pendingSchedule = pendingSchedule,
                        onSchedule = {
                            schedulePickerOpen = false
                            onScheduleSelected(it)
                        },
                        // The task forms are taller than the presets. The strip is measured without a height to keep, so
                        // the panel is capped by the window itself: what is left above the header, the status line, the
                        // card and the keyboard; it scrolls inside that (the web's sheet has its 85dvh and scrolls too).
                        // Not under 240: the send's taller tab is 219 and must keep its button — in a window too short to
                        // leave that much (a test's is 289) the panel has it and the header above goes without.
                        modifier = Modifier.heightIn(max = panelMaxHeight.coerceAtLeast(240.dp)).padding(bottom = 6.dp),
                        tasks = tasks,
                        drafts = taskDrafts,
                        onClose = { schedulePickerOpen = false },
                    )
                } else if (slashSuggestions.isEmpty() && skillSuggestions.isNotEmpty()) {
                    SkillSuggestionDropdown(
                        suggestions = skillSuggestions,
                        onSelect = { inputHandle.adopt(onSkillSelected(it)) },
                        modifier = Modifier.padding(bottom = 6.dp),
                    )
                } else if (slashSuggestions.isEmpty() && mentionSuggestions.isNotEmpty()) {
                    MentionDropdown(
                        suggestions = mentionSuggestions,
                        onSelect = { inputHandle.adopt(onMentionSelected(it)) },
                        onAction = onMentionAction,
                        modifier = Modifier.padding(bottom = 6.dp),
                    )
                }
                // Scratchlist mode banner (web drawer header twin): while Send
                // parks instead of delivering, an amber hint rides above the card.
                if (state.routesToScratchlist) {
                    ScratchlistModeHint(modifier = Modifier.padding(bottom = 6.dp))
                }
                // web `StatusBar`: the line above the card.
                ComposerStatusBar(
                    connected = connected,
                    status = status,
                    onContextClick = onContextClick,
                    onPermissionClick = onPermissionClick,
                )
                aboveCard?.invoke()
                // Web `FueCallout` over the composer: the `@`-mention explainer,
                // shown from the field's first appearance until the operator
                // acknowledges it — then never again (the store remembers).
                if (mentionFue.status == FueStatus.ENGAGING) {
                    FueCalloutCard(
                        texts = FueCalloutTexts(
                            title = stringResource(R.string.composer_rich_mentions_fue_title),
                            body = stringResource(R.string.composer_rich_mentions_fue_body),
                            dismissLabel = stringResource(R.string.fue_got_it),
                            closeLabel = stringResource(R.string.fue_close_aria_label),
                            onDismiss = mentionFue.acknowledge,
                        ),
                        tag = "fue-callout-rich-mentions",
                        modifier = Modifier.padding(start = 8.dp, end = 8.dp, bottom = 8.dp),
                    )
                }
                // The web composer card: `rounded-[20px] bg-[var(--app-secondary-bg)]`,
                // flat — no border, no shadow.
                // web `sendError ? 'ring-1 ring-red-500' : ''`: while the line about a send it could
                // not make stands over it, the card has a 1px red ring — outside its edge, taking no
                // room, as a box-shadow ring does.
                Surface(
                    color = composerSurface,
                    shape = ComposerCardShape,
                    modifier = Modifier
                        .fillMaxWidth()
                        // Expanded, the card takes what the status line and the strip's
                        // own padding leave: web `flex-1 min-h-0` on the shell's inner box.
                        .then(if (expanded) Modifier.weight(1f) else Modifier)
                        .then(if (onCardHeightChanged != null) Modifier.onSizeChanged { onCardHeightChanged(it.height) } else Modifier)
                        .then(
                            if (LocalComposerSendError.current) Modifier.sendErrorRing(ComposerCornerRadius)
                            else Modifier,
                        ),
                ) {
                    Column(if (expanded) Modifier.fillMaxSize() else Modifier.animateContentSize()) {
                        if (state.isImportingShare) {
                            Text(
                                stringResource(R.string.share_importing),
                                style = HapiTypography.caption,
                                color = MaterialTheme.hapi.textSecondary,
                                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp),
                            )
                        }
                        if (attachments.isNotEmpty()) {
                            // Long-press-drag reorders chips live (web twin:
                            // SortableComposerAttachments.tsx). pointerInput sits
                            // AFTER padding in the chain so pointer positions share
                            // the content-origin coordinate space with
                            // visibleItemsInfo offsets; keyed on Unit + updated
                            // callbacks so upload-status list churn never cancels
                            // a drag mid-gesture.
                            val listState = rememberLazyListState()
                            var draggingId by remember { mutableStateOf<String?>(null) }
                            // One gallery for the whole tray (web
                            // `galleryId="composer-attachments"`): a chip opens
                            // it at its own picture and ←/→ pages the rest.
                            val gallery = remember(attachments) { composerAttachmentGallery(attachments) }
                            var previewId by remember { mutableStateOf<String?>(null) }
                            val currentOnMove by rememberUpdatedState(onAttachmentMove)
                            val haptics = LocalHapticFeedback.current

                            fun itemUnder(x: Float) =
                                listState.layoutInfo.visibleItemsInfo.firstOrNull {
                                    x >= it.offset && x < it.offset + it.size
                                }

                            LazyRow(
                                state = listState,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 2.dp)
                                    .pointerInput(Unit) {
                                        detectDragGesturesAfterLongPress(
                                            onDragStart = { offset ->
                                                val picked = itemUnder(offset.x)?.key as? String
                                                if (picked != null) {
                                                    draggingId = picked
                                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                }
                                            },
                                            onDrag = { change, _ ->
                                                change.consume()
                                                val active = draggingId
                                                    ?: return@detectDragGesturesAfterLongPress
                                                val activeItem = listState.layoutInfo.visibleItemsInfo
                                                    .firstOrNull { it.key == active }
                                                    ?: return@detectDragGesturesAfterLongPress
                                                val target = itemUnder(change.position.x)
                                                    ?: return@detectDragGesturesAfterLongPress
                                                // Swap on crossing; keyed items keep
                                                // identity across swaps (no animateItem).
                                                if (target.index != activeItem.index) {
                                                    currentOnMove(activeItem.index, target.index)
                                                }
                                            },
                                            onDragEnd = { draggingId = null },
                                            onDragCancel = { draggingId = null },
                                        )
                                    },
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                items(attachments, key = { it.id }) { attachment ->
                                    ComposerAttachmentChip(
                                        attachment = attachment,
                                        dragging = attachment.id == draggingId,
                                        onRetry = { onAttachmentRetry(attachment.id) },
                                        onRemove = { onAttachmentRemove(attachment.id) },
                                        onOpenPreview = { previewId = attachment.id },
                                    )
                                }
                            }
                            val previewIndex = composerAttachmentGalleryIndex(gallery, previewId)
                            if (previewIndex >= 0) {
                                ZoomableImageViewerDialog(
                                    images = gallery.map { entry ->
                                        ZoomableImage(
                                            content = ZoomableImageContent.Loaded(entry.bytes),
                                            fileName = entry.fileName,
                                            sizeBytes = entry.sizeBytes,
                                        )
                                    },
                                    initialIndex = previewIndex,
                                    onDismiss = { previewId = null },
                                )
                            }
                        }
                        if (pendingSchedule != null) {
                            ScheduleCapsule(
                                pending = pendingSchedule,
                                onClear = {
                                    schedulePickerOpen = false
                                    onClearSchedule()
                                },
                                modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 10.dp),
                            )
                        }
                        if (recording != null) {
                            RecordingChip(
                                startedAtMs = recording.startedAtMs,
                                onCancel = onDictationCancel,
                                modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 10.dp),
                            )
                            if (recording.partial.isNotEmpty()) {
                                // Streaming (interim) preview — web shows the live
                                // partialTranscript above the input (slice C-③).
                                Text(
                                    text = recording.partial,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = 16.dp, end = 16.dp, top = 2.dp),
                                )
                            }
                        }
                        // The web composer card: a column of the text area and the
                        // toolbar, with the primary action as a block that fills the
                        // card's height on the right.
                        Row(
                            modifier = Modifier.fillMaxWidth()
                                // Collapsed, the row is as tall as the taller of the editor
                                // and the primary block (`height(IntrinsicSize.Min)`); expanded
                                // it takes the card's height (web `flex-1` on both).
                                .then(if (expanded) Modifier.weight(1f) else Modifier.height(IntrinsicSize.Min)),
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .then(if (expanded) Modifier.fillMaxHeight() else Modifier),
                            ) {
                                // One field instance: Enter-key behavior (stack Chat
                                // settings, web `hapi-composer-enter-behavior`): newline
                                // keeps the stock multiline field (Enter inserts a line
                                // break); send swaps the IME action so Enter submits
                                // through the same gate as the primary button (an IME
                                // Send action offers no newline entry, hence the newline
                                // default).
                                val enterBehavior = LocalChatSettings.current.enterBehavior
                                val sendOnEnter = enterBehavior == ComposerEnterBehavior.SEND
                                val placeholder = stringResource(R.string.chat_composer_placeholder)
                                AtomicMentionInput(
                                    value = inputValue,
                                    onValueChange = onTextChange,
                                    handle = inputHandle,
                                    enabled = !state.isImportingShare,
                                    sendOnEnter = sendOnEnter,
                                    canSend = gate.action == ComposerPrimaryAction.Send && gate.canSubmit,
                                    onSend = { submit() },
                                    onPasteAttachment = onPasteFromClipboard,
                                    focusRequest = state.focusRequest,
                                    placeholder = placeholder,
                                    // Expanded, the editor keeps the window's height and scrolls
                                    // its own text (web `h-full flex-1 overflow-y-auto`); the
                                    // field stops at six lines otherwise.
                                    maxLines = if (expanded) Int.MAX_VALUE else DEFAULT_COMPOSER_MAX_LINES,
                                    fillHeight = expanded,
                                    onEscape = if (expanded) ({ isExpanded = false; true }) else null,
                                    // web: `px-4 py-3`, the text at 16/24, a 48px minimum.
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .then(if (expanded) Modifier.weight(1f) else Modifier.defaultMinSize(minHeight = 48.dp))
                                        .testTag("chat-composer-input")
                                        .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 12.dp),
                                    decoration = {
                                        // The web placeholder is smaller than the typed text.
                                        Text(
                                            text = placeholder,
                                            style = MaterialTheme.typography.bodyLarge.copy(fontSize = 9.6.sp, lineHeight = 22.sp),
                                            color = MaterialTheme.hapi.hint,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    },
                                )
                                // web: the toolbar row is `h-10 px-2 pb-2` — 32px round
                                // buttons 4px apart — in two parts: the item list
                                // (`#composer-toolbar-items`, from the start) and, at
                                // the row's end, the dictation button (`DictationButton`).
                                // Measured on the web (412px): the 32px buttons sit at
                                // the top of the row, 8px above the card's bottom edge.
                                val toolbarLayout = LocalChatSettings.current.composerToolbarLayout
                                val toolbarScroll = rememberScrollState()
                                val toolbarArrangement = when (toolbarLayout.mode) {
                                    ComposerToolbarLayoutMode.LEFT -> Arrangement.spacedBy(4.dp, Alignment.Start)
                                    ComposerToolbarLayoutMode.CENTER -> Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally)
                                    ComposerToolbarLayoutMode.RIGHT -> Arrangement.spacedBy(4.dp, Alignment.End)
                                    ComposerToolbarLayoutMode.SPLIT -> Arrangement.spacedBy(4.dp, Alignment.Start)
                                }
                                @Composable
                                fun RenderToolbarItem(item: ComposerToolbarItemId) {
                                    when (item) {
                                        ComposerToolbarItemId.ATTACHMENT -> if (onAddAttachment != null) {
                                            ComposerToolButton(
                                                iconRes = 0,
                                                icon = HapiIcons.Attachment,
                                                contentDescription = stringResource(R.string.chat_composer_add_attachment),
                                                onClick = onAddAttachment,
                                                enabled = !hasSchedule,
                                                touchHeight = 40.dp,
                                                tag = "composer-attach",
                                            )
                                        }
                                        ComposerToolbarItemId.SETTINGS -> if (onOpenSettings != null) {
                                            ComposerToolButton(
                                                iconRes = 0,
                                                icon = HapiIcons.Settings,
                                                contentDescription = stringResource(R.string.chat_open_settings),
                                                onClick = onOpenSettings,
                                                touchHeight = 40.dp,
                                                tag = "composer-settings",
                                            )
                                        }
                                        // Web `ComposerExpandButton`: the same button both ways,
                                        // its glyph and its description saying which way.
                                        // Web `ComposerButtons.tsx:937-965`: one pill for the codex
                                        // service tier, pressed while it is on and posting the
                                        // other of the sheet's two states on a tap.
                                        ComposerToolbarItemId.FAST -> if (onFastModeToggle != null) {
                                            ComposerToolPill(
                                                text = stringResource(R.string.chat_config_fast_mode_fast),
                                                contentDescription = stringResource(R.string.chat_config_fast_mode),
                                                selected = fastModeEnabled,
                                                enabled = !state.isSending && !state.isImportingShare,
                                                onClick = onFastModeToggle,
                                                tag = "composer-fast",
                                            )
                                        }
                                        // Web `ComposerButtons.tsx:966-1014`: the model and the effort
                                        // as pills that say where the session stands and open the sheet
                                        // whose rows move them.
                                        ComposerToolbarItemId.MODEL -> {
                                            val label = modelValueLabel
                                            if (label != null && onModelValueClick != null) {
                                                ComposerToolPill(
                                                    text = label,
                                                    enabled = !state.isSending && !state.isImportingShare,
                                                    onClick = onModelValueClick,
                                                    tag = "composer-model",
                                                    chevron = true,
                                                )
                                            }
                                        }
                                        ComposerToolbarItemId.EFFORT -> {
                                            val label = effortValueLabel
                                            if (label != null && onEffortValueClick != null) {
                                                ComposerToolPill(
                                                    text = label,
                                                    enabled = !state.isSending && !state.isImportingShare,
                                                    onClick = onEffortValueClick,
                                                    tag = "composer-effort",
                                                    chevron = true,
                                                )
                                            }
                                        }
                                        ComposerToolbarItemId.EXPAND -> ComposerToolButton(
                                            iconRes = 0,
                                            icon = if (expanded) HapiIcons.ComposerCollapse else HapiIcons.ComposerExpand,
                                            contentDescription = stringResource(
                                                if (expanded) R.string.chat_composer_collapse else R.string.chat_composer_expand,
                                            ),
                                            onClick = { isExpanded = !isExpanded },
                                            touchHeight = 40.dp,
                                            tag = "composer-expand",
                                        )
                                        // Web `TerminalButton`: the only composer entry into the
                                        // session's PTY; hidden (null) where the screen has no
                                        // terminal to offer. First sighting: the tap that opens the
                                        // explainer only explains — "Got it" then navigates (#2011).
                                        ComposerToolbarItemId.TERMINAL -> if (onOpenTerminal != null) {
                                            ComposerTerminalButton(
                                                fue = terminalFue,
                                                enabled = !state.isSending && !state.isImportingShare,
                                                onOpen = onOpenTerminal,
                                            )
                                        }
                                        // Web `ComposerButtons.tsx:1050-1074`: only a connected voice
                                        // session has one (null otherwise), and it mutes the take in
                                        // flight without leaving the conversation.
                                        ComposerToolbarItemId.VOICE_MIC -> {
                                            val muted = voiceMicMuted
                                            if (muted != null && onVoiceMicToggle != null) {
                                                ComposerToolButton(
                                                    iconRes = 0,
                                                    icon = HapiIcons.VoiceAssistant,
                                                    contentDescription = stringResource(
                                                        if (muted) R.string.chat_composer_voice_unmute else R.string.chat_composer_voice_mute,
                                                    ),
                                                    onClick = onVoiceMicToggle,
                                                    container = if (muted) MaterialTheme.hapiTokens.subtleBg else null,
                                                    touchHeight = 40.dp,
                                                    tag = "composer-voice-mic",
                                                )
                                            }
                                        }
                                        ComposerToolbarItemId.SCRATCHLIST -> if (onToggleScratchlist != null) {
                                            ScratchlistToggleButton(
                                                active = state.routesToScratchlist,
                                                count = scratchlistCount,
                                                fue = scratchlistFue,
                                                onClick = onToggleScratchlist,
                                                modifier = Modifier.testTag("composer-scratchlist"),
                                            )
                                        }
                                        ComposerToolbarItemId.SCHEDULE -> {
                                            val scheduled = hasSchedule
                                            ComposerToolButton(
                                                iconRes = 0,
                                                icon = HapiIcons.Schedule,
                                                contentDescription = stringResource(R.string.chat_schedule_send),
                                                onClick = { schedulePickerOpen = !schedulePickerOpen },
                                                enabled = !state.isSending && attachments.isEmpty(),
                                                container = if (scheduled) HapiPalette.blue500 else null,
                                                tint = if (scheduled) Color.White else null,
                                                touchHeight = 40.dp,
                                                tag = "composer-schedule",
                                            )
                                        }
                                        ComposerToolbarItemId.ABORT -> ComposerToolButton(
                                            iconRes = 0,
                                            icon = if (state.aborting) HapiIcons.AbortSpinner else HapiIcons.Abort,
                                            contentDescription = stringResource(R.string.chat_composer_abort),
                                            onClick = onAbort,
                                            enabled = state.canSteer && !state.isSending && !state.isImportingShare &&
                                                !state.aborting,
                                            touchHeight = 40.dp,
                                            tag = "composer-abort",
                                            spinning = state.aborting,
                                        )
                                    }
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(40.dp)
                                        .padding(start = 8.dp, end = 8.dp),
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    // The item strip scrolls sideways once it outgrows the card (web
                                    // `overflow-x-auto`), and is never narrower than the card, so the
                                    // alignment the operator chose still reads while there is room. P6r's
                                    // model/effort pills are words rather than 32px circles: without this a
                                    // row holding all four of its actions pushed the last of them off the
                                    // card, out of reach.
                                    BoxWithConstraints(modifier = Modifier.weight(1f)) {
                                        val strip = maxWidth
                                        Row(
                                            modifier = Modifier
                                                .height(40.dp)
                                                .horizontalScroll(toolbarScroll)
                                                .widthIn(min = strip)
                                                .testTag("composer-toolbar-items"),
                                            verticalAlignment = Alignment.Top,
                                            horizontalArrangement = if (toolbarLayout.mode == ComposerToolbarLayoutMode.SPLIT) {
                                                Arrangement.SpaceBetween
                                            } else {
                                                toolbarArrangement
                                            },
                                        ) {
                                            if (toolbarLayout.mode == ComposerToolbarLayoutMode.SPLIT) {
                                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                    toolbarLayout.visibleLeftItems().forEach { RenderToolbarItem(it) }
                                                }
                                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                    toolbarLayout.visibleRightItems().forEach { RenderToolbarItem(it) }
                                                }
                                            } else {
                                                toolbarLayout.visibleLeftItems().forEach { RenderToolbarItem(it) }
                                            }
                                        }
                                    }
                                    // P7b: one voice toggle on the screen, never two. The
                                    // primary block owns the switch unless a draft has taken
                                    // Send from it (web `shouldShowDraftVoiceButton`), so this
                                    // mic appears beside a draft and nowhere else — not beside
                                    // the empty-draft microphone, not during a take, and not
                                    // during a call, whose one Stop is the primary's.
                                    if (composerShowsToolbarMic(state, gate, dictation, voiceCall)) {
                                        MicButton(onToggle = onDictationToggle)
                                    }
                                }
                            }
                            // Web `ComposerButtons.tsx`: `isDictation && isConnected &&
                            // dictationCanDirectSend` draws a small Send beside the
                            // primary (`ml-1 self-center h-8 w-8 rounded-full bg-black`)
                            // — its 4dp margin sits between the two here, where the
                            // primary is the one at the row's end. P7c: a 56×48 capsule
                            // on the composer's own 20dp corner instead of the web's
                            // 32dp disc, so the target is the 48dp a thumb is promised
                            // (see [ComposerSecondarySendWidth]).
                            if (dictationCanDirectSend) {
                                ComposerSecondarySend(
                                    onClick = { dictateSend() },
                                    enabled = !state.isSending && !state.isImportingShare,
                                    modifier = Modifier.align(Alignment.Bottom),
                                )
                            }
                            PrimaryActionButton(
                                state = state,
                                gate = gate,
                                dictation = dictation,
                                voiceCall = voiceCall,
                                onVoiceCallToggle = onVoiceCallToggle,
                                onDictationToggle = onDictationToggle,
                                onSend = { submit() },
                                onSendSteer = { submit(steer = true) },
                                onAbort = onAbort,
                                // Both sit on the card's bottom edge, level with the
                                // toolbar row above it, where the thumb already is.
                                modifier = Modifier
                                    .align(Alignment.Bottom)
                                    .padding(end = 8.dp, bottom = 8.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    if (isExpanded) {
        // A window of its own: the composer is hosted in the chat page's bottom bar,
        // and only a window can cover the conversation the way the web's
        // `max-sm:fixed max-sm:inset-x-0 max-sm:top-0` shell does. The system's back
        // gesture cancels it (`onDismissRequest`); Escape closes it here, and again
        // in the editor itself, where a hardware keyboard's keys arrive first.
        Dialog(
            onDismissRequest = { isExpanded = false },
            properties = DialogProperties(
                usePlatformDefaultWidth = false,
                dismissOnClickOutside = false,
                decorFitsSystemWindows = false,
            ),
        ) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .onPreviewKeyEvent { event ->
                            if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) {
                                isExpanded = false
                                true
                            } else {
                                false
                            }
                        }
                        .testTag("chat-composer-expanded"),
                ) {
                    ComposerStrip(expanded = true)
                }
            }
        }
    } else {
        ComposerStrip(expanded = false)
    }
}

private val ComposerCornerRadius = 20.dp
private val ComposerCardShape = RoundedCornerShape(ComposerCornerRadius)

/**
 * The primary action's measures (P7c): the web's 64dp width, and a height that
 * does not follow the card — 48dp, the smallest tap target the platform's
 * guidance allows, so the send key never grows into a slab under a tall draft.
 */
private val ComposerPrimaryWidth = 64.dp
private val ComposerPrimaryHeight = 48.dp

/**
 * The round Send that sits beside the primary while a take records — a capsule
 * now (P7c). Two shapes were on the table:
 *
 * - **an ellipse** (`CircleShape`, what the web draws: `h-8 w-8 rounded-full`):
 *   a 32dp disc, 16dp of target — under the 48dp a thumb is promised, and
 *   visually a *status* dot rather than a button, which is exactly what the
 *   stop mark it stands beside already looks like;
 * - **a capsule** (`RoundedCornerShape(ComposerCornerRadius)`, the composer
 *   card's own 20dp): the same corner language as the card and the primary it
 *   sits next to, and — at 56×48 — 8dp less wide than the primary, so it still
 *   reads as the smaller, secondary way to send.
 *
 * The capsule wins: in a row of two sends, the shape has to say "same
 * family, less weight", and a disc says "indicator". Its box is the target, so
 * the tap area is the 56×48, not the glyph.
 */
private val ComposerSecondarySendWidth = 56.dp
private val ComposerSecondarySendHeight = 48.dp

/** The collapsed editor's ceiling: six lines, then it scrolls inside itself. */
private const val DEFAULT_COMPOSER_MAX_LINES = 6

/**
 * Puts the caret in the composer's editor and asks for the keyboard — what the
 * expanded strip does on the frame it opens (`ComposerExpandButton` on the web
 * leaves the textarea focused: it *is* the same textarea there). Silent when no
 * editor is composed yet, or when the platform has no keyboard to show.
 */
private fun requestComposerFocus(
    handle: AtomicMentionInputHandle,
    keyboard: SoftwareKeyboardController?,
) {
    val field = handle.field ?: return
    if (!field.isEnabled) return
    field.requestFocus()
    keyboard?.show()
}

// ------------------------------------------------------------- send gate --

internal enum class ComposerPrimaryAction {
    Sending,
    Stop,
    Send,
}

/** What the primary action shows and whether Send may fire (button and Ctrl/⌘+Enter share it). */
internal data class ComposerSendGate(val action: ComposerPrimaryAction, val canSubmit: Boolean)

internal fun composerSendGate(state: ComposerUiState, attachments: List<ComposerAttachmentUi>): ComposerSendGate {
    val hasText = state.text.isNotBlank()
    val hasDraft = hasText || attachments.isNotEmpty()
    // Attachments gate the send like the web: every chip must settle Ready
    // (uploading waits, failed must be retried or removed); a ready tray
    // allows an attachments-only send (wire: text or attachments required).
    val attachmentsBusy = attachments.any { it.status != ComposerAttachmentStatus.Ready }
    val attachmentsReady = attachments.isNotEmpty() && !attachmentsBusy
    val canSubmit = (hasText || attachmentsReady) && !attachmentsBusy && !state.isSending && !state.isImportingShare
    val action = when {
        state.isSending || state.isImportingShare -> ComposerPrimaryAction.Sending
        state.canSteer && !hasDraft -> ComposerPrimaryAction.Stop
        else -> ComposerPrimaryAction.Send
    }
    return ComposerSendGate(action, canSubmit)
}

// ---------------------------------------------------------- attachments --

/**
 * One tray chip: 36 dp thumb (image preview / MIME glyph, spinner while
 * uploading), filename + status line, ✕ to remove. A failed chip tints error
 * and taps to retry. A Ready image chip taps into the zoomable preview (web
 * `AttachmentItem` → `ImagePreview`, `cursor-zoom-in`) — the tray hosts the one
 * gallery, so [onOpenPreview] only names the chip; uploading chips and other
 * files stay as they were. [dragging] lifts + dims the chip under a reorder
 * drag (web dims the dragged chip, SortableComposerAttachments.tsx).
 */
@Composable
private fun ComposerAttachmentChip(
    attachment: ComposerAttachmentUi,
    dragging: Boolean = false,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
    onOpenPreview: () -> Unit = {},
) {
    val failed = attachment.status == ComposerAttachmentStatus.Failed
    // The preview shows the chip's own pixels (the preparer's ≤512 px JPEG, what the
    // sent bubble's thumbnail shows too); nothing else of a Ready chip is on this surface.
    val previewable = attachment.status == ComposerAttachmentStatus.Ready &&
        attachment.mimeType.startsWith("image/") && attachment.previewBytes != null
    val previewLabel = stringResource(R.string.chat_attachment_preview, attachment.filename)
    Surface(
        color = if (failed) {
            MaterialTheme.colorScheme.errorContainer
        } else {
            MaterialTheme.hapi.cardSurface
        },
        contentColor = if (failed) {
            MaterialTheme.colorScheme.onErrorContainer
        } else {
            MaterialTheme.colorScheme.onSurface
        },
        shape = RoundedCornerShape(12.dp),
        border = if (failed) null else BorderStroke(0.5.dp, MaterialTheme.hapi.divider),
        shadowElevation = if (dragging) 6.dp else 0.dp,
        onClick = {
            when {
                failed -> onRetry()
                previewable -> onOpenPreview()
            }
        },
        enabled = failed || previewable,
        modifier = Modifier
            .testTag("composer-attachment-${attachment.id}")
            .then(if (previewable) Modifier.semantics { contentDescription = previewLabel } else Modifier),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .graphicsLayer { alpha = if (dragging) 0.65f else 1f }
                .padding(start = 6.dp, top = 6.dp, bottom = 6.dp),
        ) {
            ChipThumb(attachment)
            Column(modifier = Modifier.padding(start = 8.dp).widthIn(max = 132.dp)) {
                Text(
                    text = attachment.filename,
                    style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
                    maxLines = 1,
                    overflow = TextOverflow.MiddleEllipsis,
                )
                Text(
                    text = when (attachment.status) {
                        ComposerAttachmentStatus.Uploading -> {
                            val progress = attachment.uploadProgress
                            if (progress != null) {
                                stringResource(
                                    R.string.chat_attachment_uploading_percent,
                                    (progress * 100f).toInt().coerceIn(0, 100),
                                )
                            } else {
                                stringResource(R.string.chat_attachment_uploading)
                            }
                        }
                        ComposerAttachmentStatus.Failed -> stringResource(R.string.chat_attachment_failed_retry)
                        ComposerAttachmentStatus.Ready -> formatChipSize(attachment.sizeBytes)
                    },
                    style = HapiTypography.caption,
                    color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.hapi.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            ComposerToolButton(
                // web `RemoveIcon`: a 12px cross.
                iconRes = 0,
                icon = HapiIcons.AttachmentRemove,
                contentDescription = stringResource(R.string.chat_attachment_remove, attachment.filename),
                onClick = onRemove,
                iconSize = 12.dp,
                slotSize = 40.dp,
            )
        }
    }
}

@Composable
private fun ChipThumb(attachment: ComposerAttachmentUi) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(36.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(MaterialTheme.colorScheme.surfaceContainerHighest),
    ) {
        val thumbnail = rememberChipThumbnail(attachment.previewBytes)
        if (thumbnail != null) {
            Image(
                bitmap = thumbnail,
                contentDescription = attachment.filename,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(36.dp)
                    .graphicsLayer {
                        alpha = if (attachment.status == ComposerAttachmentStatus.Uploading) 0.4f else 1f
                    },
            )
        } else {
            // web: `PhotoIcon` for an image, `FileIcon` for anything else.
            Icon(
                imageVector = if (attachment.mimeType.startsWith("image/")) HapiIcons.Photo else HapiIcons.File,
                contentDescription = null,
                tint = MaterialTheme.hapi.textSecondary,
                modifier = Modifier.size(18.dp),
            )
        }
        if (attachment.status == ComposerAttachmentStatus.Uploading) {
            val progress = attachment.uploadProgress
            if (progress != null && progress > 0f) {
                CircularProgressIndicator(
                    progress = { progress },
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                )
            } else {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
            }
        }
    }
}

/** `12.3 MB` / `456 KB` / `789 B` chip size label. */
internal fun formatChipSize(bytes: Long): String = when {
    bytes >= 1024 * 1024 -> "%.1f MB".format(bytes / (1024.0 * 1024.0))
    bytes >= 1024 -> "%.0f KB".format(bytes / 1024.0)
    else -> "$bytes B"
}

/**
 * The composer's zoomable gallery: every chip whose picture can be opened, in
 * tray order — the Android stand-in for the web's shared
 * `galleryId="composer-attachments"` (`AttachmentItem.tsx:233`, whose
 * `ImagePreview` buttons are collected in DOM order on tap).
 *
 * Only a Ready image with preview bytes is in it: an upload in flight has no
 * final picture, a failed one has nothing to show, and a non-image renders a
 * glyph rather than a thumbnail — the web's own `previewUrl && !isError`
 * condition. Skipping them here (rather than at tap time) is what makes the
 * gallery's indices and its page counter match what the tray shows.
 */
internal fun composerAttachmentGallery(attachments: List<ComposerAttachmentUi>): List<ComposerGalleryImage> =
    attachments.mapNotNull { attachment ->
        val bytes = attachment.previewBytes
        if (attachment.status != ComposerAttachmentStatus.Ready ||
            !attachment.mimeType.startsWith("image/") ||
            bytes == null
        ) {
            null
        } else {
            ComposerGalleryImage(
                id = attachment.id,
                fileName = attachment.filename,
                bytes = bytes,
                sizeBytes = attachment.sizeBytes,
            )
        }
    }

/**
 * One page of the composer's gallery: the chip's identity (what a tap names),
 * its file name and the thumbnail bytes the viewer decodes — the same ≤512 px
 * JPEG the chip shows.
 */
internal class ComposerGalleryImage(
    val id: String,
    val fileName: String,
    val bytes: ByteArray,
    val sizeBytes: Long,
)

/** Where a tapped chip sits in [composerAttachmentGallery] (-1 when it is not in it). */
internal fun composerAttachmentGalleryIndex(gallery: List<ComposerGalleryImage>, id: String?): Int {
    if (id == null) return -1
    return gallery.indexOfFirst { it.id == id }
}

/**
 * Park affordance gate (the web overflow item's own condition): the quick
 * action renders only when the scratchlist feature is on and the composer
 * actually holds a non-blank draft to park.
 */
internal fun parkDraftEligible(scratchlistEnabled: Boolean, draftText: String): Boolean =
    scratchlistEnabled && draftText.isNotBlank()

/** Shared 48 dp touch target with a centered 38 dp visual circle. */

// ------------------------------------------------------------- schedule --

/**
 * Pending scheduled-send capsule (iOS "Scheduled · In 30 minutes"): presets
 * keep their raw web labels (`+30m`, resolved at the Send tap), absolute
 * picks show the web `formatScheduledTime` text. × clears the pick.
 */
@Composable
private fun ScheduleCapsule(pending: PendingSchedule, onClear: () -> Unit, modifier: Modifier = Modifier) {
    val accent = MaterialTheme.colorScheme.primary
    val whenLabel = when (pending) {
        is PendingSchedule.Preset -> pending.preset
        is PendingSchedule.Absolute -> ScheduleSend.formatScheduledTime(pending.ms)
    }
    Surface(
        color = accent.copy(alpha = 0.12f),
        contentColor = accent,
        shape = CircleShape,
        modifier = modifier.testTag("chat-schedule-capsule"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 10.dp)) {
            // web: the 14px clock a scheduled time is marked with.
            Icon(imageVector = HapiIcons.QueueClock, contentDescription = null, modifier = Modifier.size(14.dp))
            Text(
                text = stringResource(R.string.chat_schedule_capsule, whenLabel),
                style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 6.dp),
            )
            ComposerToolButton(
                iconRes = 0,
                icon = HapiIcons.AttachmentRemove,
                contentDescription = stringResource(R.string.chat_schedule_clear),
                onClick = onClear,
                iconSize = 12.dp,
                slotSize = 32.dp,
                tint = accent,
            )
        }
    }
}

// ---------------------------------------------------------------- buttons --

/** The web's `disabled:opacity-50`, on a whole button. */
private const val DisabledOpacity = 0.5f

/**
 * One toolbar pill (web `flex h-8 items-center gap-1 rounded-full px-3 text-xs
 * font-medium`): the `model` / `effort` labels and the `fast` switch sit in
 * the row as words rather than as 32px circles.
 *
 * P6r brought the Web's four remaining items to this row. The row does not
 * scroll here, so the pills are only ever drawn where an operator placed them
 * (they start in the editor's hidden tools), and each one is as tall as its
 * neighbours' targets: [touchHeight] 40 with a 32px pill inside it.
 *
 * A pill that is "on" takes the button colours (web `bg-[var(--app-button)]
 * text-[var(--app-button-text)]`) and says so as the selected state; a
 * disabled one is the whole pill at half opacity, as every other toolbar
 * button is.
 */
@Composable
private fun ComposerToolPill(
    text: String,
    onClick: () -> Unit,
    tag: String,
    /** What a screen reader calls it; the label itself when the pill only says its own value. */
    contentDescription: String = text,
    enabled: Boolean = true,
    selected: Boolean = false,
    touchHeight: Dp = 40.dp,
    /** Web `ChevronIcon`: the pill opens a list. */
    chevron: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    Box(contentAlignment = Alignment.TopCenter, modifier = Modifier.height(touchHeight)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            modifier = Modifier
                .then(if (tag.isNotEmpty()) Modifier.testTag(tag) else Modifier)
                .height(32.dp)
                .clip(CircleShape)
                .then(if (selected) Modifier.background(tokens.button) else Modifier)
                .graphicsLayer { alpha = if (enabled) 1f else DisabledOpacity }
                .combinedClickable(enabled = enabled, onClick = onClick)
                .padding(horizontal = 10.dp)
                .semantics {
                    this.contentDescription = contentDescription
                    this.selected = selected
                },
        ) {
            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                color = if (selected) tokens.buttonText else tokens.fg.copy(alpha = 0.60f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (chevron) {
                Icon(
                    imageVector = HapiIcons.ComposerChevron,
                    contentDescription = null,
                    tint = if (selected) tokens.buttonText else tokens.fg.copy(alpha = 0.60f),
                    modifier = Modifier.size(12.dp),
                )
            }
        }
    }
}

/**
 * One toolbar symbol (web `h-8 w-8 rounded-full text-[var(--app-fg)]/60`): a
 * 32px circle with an 18px glyph in the foreground at 60%. A button that is
 * "on" takes a [container] and its own [tint] (web `bg-blue-500 text-white`,
 * `bg-amber-500 text-white`); a disabled one is the whole button at half
 * opacity (web `disabled:opacity-50`). A [slotSize] over 32 keeps the circle
 * centered in a larger target (the attachment chip's ✕); [touchHeight] makes
 * the toolbar's targets as tall as their row without moving the circles.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ComposerToolButton(
    iconRes: Int,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color? = null,
    iconSize: Dp = 18.dp,
    slotSize: Dp = 32.dp,
    icon: ImageVector? = null,
    container: Color? = null,
    touchHeight: Dp = slotSize,
    tag: String? = null,
    /** The icon turns while it is waited on (web `animate-spin`). */
    spinning: Boolean = false,
) {
    val base = tint ?: MaterialTheme.hapiTokens.fg.copy(alpha = 0.60f)
    // Tailwind's `animate-spin`: one turn a second, in a straight line.
    // P6f: one turn a second, none at all under reduced motion.
    val turn = rememberSpinnerTurns(label = "composer-tool-spin")
    // A target taller than its circle hangs the circle from its top edge, the
    // way the web's row leaves its spare 8px below the buttons.
    val anchor = if (touchHeight > slotSize) Alignment.TopCenter else Alignment.Center
    Box(
        contentAlignment = anchor,
        modifier = modifier
            .width(slotSize)
            .height(touchHeight)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(32.dp)
                .clip(CircleShape)
                .then(if (container != null) Modifier.background(container) else Modifier)
                .graphicsLayer { alpha = if (enabled) 1f else DisabledOpacity }
                .combinedClickable(enabled = enabled, onClick = onClick)
                .semantics(mergeDescendants = true) {
                    this.contentDescription = contentDescription
                    role = Role.Button
                    if (!enabled) disabled()
                },
        ) {
            val glyphModifier = Modifier.size(iconSize).then(if (spinning) Modifier.rotate(turn) else Modifier)
            if (icon != null) {
                Icon(imageVector = icon, contentDescription = null, tint = base, modifier = glyphModifier)
            } else {
                Icon(painter = painterResource(iconRes), contentDescription = null, tint = base, modifier = glyphModifier)
            }
        }
    }
}

// ------------------------------------------------------- scratchlist mode --

/** Web `amber-500` — the scratchlist-mode accent (send, toggle, banner). */
private val ScratchlistAmber = androidx.compose.ui.graphics.Color(0xFFF59E0B)

/**
 * The scratchlist mode's switch (web `ScratchlistToggleButton`): the same
 * round button as its neighbours; on, an amber disc with a white glyph. With
 * entries in the list and the mode off, their count sits on its top-right
 * corner (web: `h-3 min-w-[12px] px-[3px] rounded-full bg-amber-500`, 8px
 * bold white digits).
 *
 * The corner is shared with the first-sighting dot (web `FueDot`), and the two
 * never show together: the operator is being introduced to the feature *or*
 * told how many drafts are stashed, never both — the onboarding signal wins
 * until it is acknowledged, because the count cannot be read as "you have N
 * items" before the feature is understood.
 */
@Composable
private fun ScratchlistToggleButton(
    active: Boolean,
    count: Int,
    fue: FueState,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val showDot = fue.status != FueStatus.ACKNOWLEDGED
    val callout = if (fue.status == FueStatus.ENGAGING) {
        FueCalloutTexts(
            title = stringResource(R.string.composer_scratchlist_fue_title),
            body = stringResource(R.string.composer_scratchlist_fue_body),
            dismissLabel = stringResource(R.string.fue_got_it),
            closeLabel = stringResource(R.string.fue_close_aria_label),
            onDismiss = fue.acknowledge,
        )
    } else {
        null
    }
    val button: @Composable () -> Unit = {
        Box(modifier) {
            ComposerToolButton(
                iconRes = 0,
                // web `ScratchlistToggleIcon`: a page with two lines, 18px.
                icon = HapiIcons.ScratchlistToggle,
                contentDescription = stringResource(R.string.chat_composer_scratchlist_toggle),
                onClick = {
                    // First touch introduces the feature; the mode still flips,
                    // as on the web (the explainer floats over it).
                    fue.engage()
                    onClick()
                },
                container = if (active) ScratchlistAmber else null,
                tint = if (active) Color.White else null,
            )
            if (showDot) {
                FueDot(
                    label = stringResource(R.string.fue_new_feature_dot),
                    pulsing = fue.status == FueStatus.UNSEEN,
                    modifier = Modifier.align(Alignment.TopEnd),
                )
            }
            if (!showDot && !active && count > 0) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .offset(x = 2.dp, y = (-2).dp)
                        .defaultMinSize(minWidth = 12.dp, minHeight = 12.dp)
                        .clip(CircleShape)
                        .background(ScratchlistAmber)
                        .padding(horizontal = 3.dp),
                ) {
                    Text(
                        text = if (count > 99) "99+" else count.toString(),
                        color = Color.White,
                        style = HapiTypography.caption.copy(
                            fontSize = 8.sp,
                            lineHeight = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFeatureSettings = "tnum",
                        ),
                        maxLines = 1,
                    )
                }
            }
        }
    }
    if (callout != null) {
        FueCalloutPopup(texts = callout, tag = "fue-callout-scratchlist-toggle", content = button)
    } else {
        button()
    }
}

/**
 * The composer's terminal entry (web `TerminalButton`, #2011): the only
 * composer way into the session PTY, so it carries the first-sighting
 * explainer. The first tap only explains — navigating away would unmount this
 * button (and the explainer) before it could be read; "Got it" acknowledges
 * and then opens the terminal the operator asked for.
 */
@Composable
private fun ComposerTerminalButton(
    fue: FueState,
    enabled: Boolean,
    onOpen: () -> Unit,
) {
    val showDot = fue.status != FueStatus.ACKNOWLEDGED
    val callout = if (fue.status == FueStatus.ENGAGING) {
        FueCalloutTexts(
            title = stringResource(R.string.composer_terminal_fue_title),
            body = stringResource(R.string.composer_terminal_fue_body),
            dismissLabel = stringResource(R.string.fue_got_it),
            closeLabel = stringResource(R.string.fue_close_aria_label),
            onDismiss = {
                fue.acknowledge()
                onOpen()
            },
        )
    } else {
        null
    }
    val button: @Composable () -> Unit = {
        Box {
            ComposerToolButton(
                iconRes = 0,
                icon = HapiIcons.Terminal,
                contentDescription = stringResource(R.string.chat_open_terminal),
                onClick = {
                    if (showDot) fue.engage() else onOpen()
                },
                enabled = enabled,
                touchHeight = 40.dp,
                tag = "composer-terminal",
            )
            if (showDot) {
                FueDot(
                    label = stringResource(R.string.fue_new_feature_dot),
                    pulsing = fue.status == FueStatus.UNSEEN,
                    modifier = Modifier.align(Alignment.TopEnd),
                )
            }
        }
    }
    if (callout != null) {
        FueCalloutPopup(texts = callout, tag = "fue-callout-composer-terminal", content = button)
    } else {
        button()
    }
}

/**
 * Mode banner above the composer card while Send parks instead of delivering
 * (the web drawer's amber border + "held — not sent" pill, compacted).
 */
@Composable
private fun ScratchlistModeHint(modifier: Modifier = Modifier) {
    Surface(
        color = ScratchlistAmber.copy(alpha = 0.12f),
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, ScratchlistAmber.copy(alpha = 0.55f)),
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
        ) {
            Icon(
                HapiNoteGlyph,
                contentDescription = null,
                tint = ScratchlistAmber,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = stringResource(R.string.chat_scratchlist_mode_hint),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 8.dp),
            )
            Surface(
                color = ScratchlistAmber,
                contentColor = androidx.compose.ui.graphics.Color.White,
                shape = RoundedCornerShape(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.chat_scratchlist_held_label),
                    style = MaterialTheme.typography.labelSmall,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                )
            }
        }
    }
}

// -------------------------------------------------------- slash dropdown --

private val PopupShape = RoundedCornerShape(16.dp)

/** Suggestion popup chrome (iOS: composer surface, 16pt corners, soft shadow). */
@Composable
private fun SuggestionPopup(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val fill = MaterialTheme.hapi.composerSurface
    Surface(
        color = fill,
        shape = PopupShape,
        border = BorderStroke(0.5.dp, MaterialTheme.hapi.divider),
        // iOS popup: black 6%, 6pt blur, 2pt down.
        modifier = modifier
            .fillMaxWidth()
            .then(
                if (MaterialTheme.hapi.isDark) Modifier
                else Modifier.drawWithCache { softShadow(fill, 16.dp, Color.Black.copy(alpha = 0.06f), blur = 6.dp) },
            ),
        content = content,
    )
}

/**
 * Filtered command list above the input (web `Autocomplete.tsx` twin):
 * monospaced name + description rows, tap inserts `/name `.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SlashCommandDropdown(
    suggestions: List<SlashCommand>,
    onSelect: (SlashCommand) -> Unit,
    modifier: Modifier = Modifier,
) {
    SuggestionPopup(modifier) {
        LazyColumn(modifier = Modifier.heightIn(max = 232.dp), contentPadding = PaddingValues(vertical = 4.dp)) {
            itemsIndexed(suggestions, key = { _, command -> "${command.source}:${command.name}" }) { index, command ->
                if (index > 0) HorizontalDivider(color = MaterialTheme.hapi.divider, modifier = Modifier.padding(start = 16.dp))
                Column(
                    verticalArrangement = Arrangement.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .combinedClickable(onClick = { onSelect(command) })
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                ) {
                    Text(
                        text = "/${command.name}",
                        style = HapiTypography.code.copy(fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurface),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    command.description?.takeIf { it.isNotBlank() }?.let { description ->
                        Text(
                            text = description,
                            style = HapiTypography.rowSubtitle,
                            color = MaterialTheme.hapi.textSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SkillSuggestionDropdown(
    suggestions: List<SkillSummary>,
    onSelect: (SkillSummary) -> Unit,
    modifier: Modifier = Modifier,
) {
    SuggestionPopup(modifier) {
        LazyColumn(modifier = Modifier.heightIn(max = 240.dp), contentPadding = PaddingValues(vertical = 4.dp)) {
            itemsIndexed(suggestions, key = { _, skill -> skill.name }) { index, skill ->
                if (index > 0) HorizontalDivider(color = MaterialTheme.hapi.divider, modifier = Modifier.padding(start = 16.dp))
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .combinedClickable(onClick = { onSelect(skill) })
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                ) {
                    Text(
                        text = "$${'$'}${skill.name}",
                        style = HapiTypography.code.copy(fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurface),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    skill.description?.takeIf { it.isNotBlank() }?.let { description ->
                        Text(
                            text = description,
                            style = HapiTypography.rowSubtitle,
                            color = MaterialTheme.hapi.textSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

/**
 * `@` mention rows above the input (B-M16a, web `Autocomplete.tsx` twin):
 * session chips (`@<title>` + `Session · <id8> [· active]`) ahead of file hits
 * (`@<fileName>` + path); tap swaps the active word for the insert text.
 *
 * P6q: the session half comes in two segments (active, then inactive) and the
 * row between them is an action — P6q's `MentionSuggestion.ActionRow` — that
 * folds or unfolds the inactive half, exactly as the web's `▸ / ▾ Inactive
 * sessions` row does. It is a row of this list like any other, so its index
 * counts wherever the list is walked.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MentionDropdown(
    suggestions: List<MentionSuggestion>,
    onSelect: (MentionSuggestion) -> Unit,
    onAction: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val mentionSuggestionsDescription = stringResource(R.string.chat_mention_suggestions)
    val inactiveLabel = stringResource(R.string.chat_mentions_inactive_sessions)
    val inactiveShowHint = stringResource(R.string.chat_mentions_inactive_show)
    val inactiveFoldHint = stringResource(R.string.chat_mentions_inactive_fold)
    SuggestionPopup(modifier.semantics { contentDescription = mentionSuggestionsDescription }) {
        LazyColumn(modifier = Modifier.heightIn(max = 240.dp), contentPadding = PaddingValues(vertical = 4.dp)) {
            itemsIndexed(suggestions, key = { _, suggestion -> suggestion.key }) { index, suggestion ->
                if (index > 0) HorizontalDivider(color = MaterialTheme.hapi.divider, modifier = Modifier.padding(start = 50.dp))
                val action = suggestion as? MentionSuggestion.ActionRow
                val label = if (action != null) inactiveLabel else suggestion.label
                val description = if (action != null) {
                    if (action.expanded) inactiveFoldHint else inactiveShowHint
                } else {
                    suggestion.description
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .combinedClickable(onClick = { if (action != null) onAction() else onSelect(suggestion) })
                        .semantics {
                            if (action != null) contentDescription = "$label · $description"
                        }
                        .testTag(if (action != null) "mention-inactive-toggle" else "mention-row")
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                ) {
                    // web: a session is `MessageIcon`, a file `FileIcon`, and the
                    // folding row wears `▾` (expanded) / `▸` (folded).
                    Icon(
                        imageVector = when {
                            action != null -> if (action.expanded) HapiIcons.ChevronDown else HapiIcons.Chevron
                            suggestion is MentionSuggestion.SessionMention -> HapiIcons.Message
                            else -> HapiIcons.File
                        },
                        contentDescription = null,
                        tint = MaterialTheme.hapi.textSecondary,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(modifier = Modifier.padding(start = 14.dp)) {
                        Text(
                            text = label,
                            style = HapiTypography.rowTitle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (description.isNotEmpty()) {
                            Text(
                                text = description,
                                style = HapiTypography.rowSubtitle,
                                color = MaterialTheme.hapi.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.MiddleEllipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------- dictation --

/** Elapsed-time recording strip with a cancel affordance (discards the take). */
@Composable
private fun RecordingChip(
    startedAtMs: Long,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
    /** Injectable clock for previews. */
    now: () -> Long = System::currentTimeMillis,
) {
    var elapsedSec by remember(startedAtMs) {
        mutableLongStateOf(((now() - startedAtMs) / 1000).coerceAtLeast(0))
    }
    LaunchedEffect(startedAtMs) {
        while (true) {
            elapsedSec = ((now() - startedAtMs) / 1000).coerceAtLeast(0)
            delay(250)
        }
    }
    val error = MaterialTheme.colorScheme.error
    Surface(
        color = error.copy(alpha = 0.10f),
        contentColor = error,
        shape = RoundedCornerShape(12.dp),
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = stringResource(R.string.chat_recording, formatElapsed(elapsedSec)),
                style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 12.dp),
            )
            TextButton(
                onClick = onCancel,
                contentPadding = PaddingValues(horizontal = 12.dp),
                modifier = Modifier.heightIn(min = 36.dp).defaultMinSize(minHeight = 36.dp),
            ) { Text(stringResource(R.string.chat_cancel), color = error, style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium)) }
        }
    }
}

/** `m:ss` elapsed-time label for the recording chip. */
internal fun formatElapsed(totalSeconds: Long): String {
    val minutes = totalSeconds / 60
    val seconds = totalSeconds % 60
    return "%d:%02d".format(minutes, seconds)
}

/**
 * Web `shouldShowDraftVoiceButton` (`ComposerButtons.tsx:102-116`): the
 * compact dictation button exists to keep voice reachable *while a draft owns
 * Send* — the primary block cannot be the switch then. So it is drawn only
 * when all of that holds: there is something to send ([ComposerSendGate]'s
 * `canSubmit`), voice is wired at all, no take is in flight (web
 * `voiceStatus === 'connecting' | 'connected'`), no voice call is live (its
 * one toggle is the primary's spinner or Stop), and the scratchlist routing is
 * not holding Send for the park button.
 *
 * Everything else — an empty draft, a take that records or transcribes, a call
 * that connects or is up — leaves exactly one voice affordance on the screen,
 * which is the primary block's ([composerPrimaryFace]).
 */
internal fun composerShowsToolbarMic(
    state: ComposerUiState,
    gate: ComposerSendGate,
    dictation: DictationState?,
    voiceCall: ComposerVoiceCall?,
): Boolean {
    val voiceWired = dictation != null || voiceCall != null
    val takeIdle = dictation == null || dictation is DictationState.Idle
    return gate.canSubmit && voiceWired && takeIdle && !state.routesToScratchlist && voiceCall == null
}

/**
 * The compact dictation entry (web `DictationButton`, toolbar variant): a
 * 32px slot at the row's end, the web's glyph at 18px, the same toggle
 * ([ChatComposer]'s `onDictationToggle` routes to the call when a call is what
 * voice means for this session). [composerShowsToolbarMic] is the only reason
 * it exists: with a draft on screen the primary block is Send, so this is where
 * dictation starts; every other state has that switch already.
 */
@Composable
private fun MicButton(onToggle: () -> Unit) {
    ComposerToolButton(
        iconRes = 0,
        icon = HapiIcons.VoiceAssistant,
        contentDescription = stringResource(R.string.chat_composer_mic),
        onClick = onToggle,
        touchHeight = 40.dp,
        tag = "composer-dictate",
    )
}

/**
 * The second Send beside a Stop (web `ComposerButtons.tsx`'s round
 * `dictationCanDirectSend` button, P7c): a 56×48 capsule on the composer
 * card's own 20dp corner, in the theme's primary pair (`bg-black text-white`),
 * with the web's 16px arrow. It keeps the web's 4dp gap before the primary and
 * sits on the same bottom edge, so the two read as one control cluster; the
 * whole capsule is the target, which is the 48dp the platform asks for (the
 * web's 32dp disc was under it).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ComposerSecondarySend(onClick: () -> Unit, enabled: Boolean = true, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val label = stringResource(R.string.chat_composer_send)
    Box(
        contentAlignment = Alignment.BottomCenter,
        modifier = modifier
            .testTag("composer-dictation-send")
            .padding(end = 4.dp, bottom = 8.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .width(ComposerSecondarySendWidth)
                .height(ComposerSecondarySendHeight)
                .clip(RoundedCornerShape(ComposerCornerRadius))
                .background(tokens.button)
                .graphicsLayer { alpha = if (enabled) 1f else DisabledOpacity }
                .combinedClickable(enabled = enabled, onClick = onClick)
                .semantics(mergeDescendants = true) {
                    contentDescription = label
                    role = Role.Button
                    if (!enabled) disabled()
                },
        ) {
            Icon(
                imageVector = HapiIcons.Send,
                contentDescription = null,
                tint = tokens.buttonText,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

// ---------------------------------------------------------------- actions --

/**
 * Web `dictationDirectSendEligible` (`lib/dictationSend.ts`): whether a tap
 * on the round Send can run the session-bound stop-and-send. Mirrors
 * `handleSend`'s dictation branch so the button and the path never disagree:
 * with chips in the tray, a pending schedule or scratchlist mode that
 * branch falls back to a stop-into-the-composer, so a visible "Send" would
 * mislead. (The session being live or resumable is the send's own business
 * here: `sendVoiceMessage` goes through the same wire as any send.)
 */
internal fun dictationDirectSendEligible(
    recording: Boolean,
    hasAttachments: Boolean,
    hasSchedule: Boolean,
    routesToScratchlist: Boolean,
): Boolean = recording && !hasAttachments && !hasSchedule && !routesToScratchlist

/**
 * Send gate shared by the primary button and the Enter-to-send IME action:
 * text or a ready attachment tray is required, an in-flight upload blocks the
 * send (web: every chip must settle Ready), and a running send ignores Enter.
 */
private fun composerCanSubmit(
    state: ComposerUiState,
    attachments: List<ComposerAttachmentUi>,
): Boolean {
    val attachmentsBusy = attachments.any { it.status != ComposerAttachmentStatus.Ready }
    val attachmentsReady = attachments.isNotEmpty() && !attachmentsBusy
    return (state.text.isNotBlank() || attachmentsReady) && !attachmentsBusy && !state.isSending
}

/** What the primary block shows, in the web `UnifiedButton`'s order (first match wins). */
internal enum class ComposerPrimaryFace {
    /** A send is leaving (`isSending` / share import): spinner, inert. */
    Sending,
    /** Dictation starting or transcribing (web `isConnecting`): spinner, inert — Send waits. */
    DictationBusy,
    /** A take records (web `isConnected`): Stop, which ends it into the composer. */
    DictationRecording,
    /** Scratchlist mode with a draft: the amber park button. */
    ScratchlistSend,
    /** A draft to send (text or a ready tray). */
    Send,
    /**
     * A voice call is connecting (web `UnifiedButton`'s `isConnecting`): the
     * spinner it answers with, and a tap ends the call. Below [Send] on
     * purpose — a draft keeps the send key, which is the one priority this
     * screen does not hand to the call (web `handleClick` checks the call
     * first because its button has no separate send of its own).
     */
    VoiceConnecting,
    /** A voice call is connected (web `isConnected`): Stop, and a tap ends the call. */
    VoiceConnected,
    /** An empty draft with dictation wired: the microphone starts a take. */
    Microphone,
    /** An empty draft without dictation: the dimmed, disabled Send. */
    Disabled,
}

/** A voice call the primary block can speak for (web `ConversationStatus`), null while there is none. */
internal enum class ComposerVoiceCall { Connecting, Connected }

internal fun composerPrimaryFace(
    state: ComposerUiState,
    gate: ComposerSendGate,
    dictation: DictationState?,
    voiceCall: ComposerVoiceCall? = null,
): ComposerPrimaryFace = when {
    gate.action == ComposerPrimaryAction.Sending -> ComposerPrimaryFace.Sending
    dictation is DictationState.Starting || dictation is DictationState.Transcribing -> ComposerPrimaryFace.DictationBusy
    dictation is DictationState.Recording -> ComposerPrimaryFace.DictationRecording
    gate.action == ComposerPrimaryAction.Send && gate.canSubmit && state.routesToScratchlist -> ComposerPrimaryFace.ScratchlistSend
    gate.action == ComposerPrimaryAction.Send && gate.canSubmit -> ComposerPrimaryFace.Send
    voiceCall == ComposerVoiceCall.Connecting -> ComposerPrimaryFace.VoiceConnecting
    voiceCall == ComposerVoiceCall.Connected -> ComposerPrimaryFace.VoiceConnected
    dictation != null -> ComposerPrimaryFace.Microphone
    else -> ComposerPrimaryFace.Disabled
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PrimaryActionButton(
    state: ComposerUiState,
    gate: ComposerSendGate,
    dictation: DictationState?,
    voiceCall: ComposerVoiceCall?,
    onVoiceCallToggle: (() -> Unit)?,
    onDictationToggle: () -> Unit,
    onSend: () -> Unit,
    onSendSteer: () -> Unit,
    onAbort: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var steerMenuOpen by remember { mutableStateOf(false) }
    val face = composerPrimaryFace(state, gate, dictation, voiceCall)
    val tokens = MaterialTheme.hapiTokens
    // P7c: the primary is a capsule, not the card's whole right edge. The web
    // stretches it (`h-full min-h-14 w-16 rounded-none rounded-r-[20px]`), so a
    // six-line draft or the expanded editor turned the send key into a 64×300
    // slab with a 16px arrow lost in the middle of it. Here it keeps the web's
    // 64dp width and stops at 48dp — the smallest a thumb is asked to hit —
    // and the card's own 20dp corner (`ComposerCornerRadius`), so it reads as
    // the same family as the surface it sits in rather than as a stripe.
    // Off (no text, sending, or a running session, whose stop is a toolbar
    // button) it is #c0c0c0 at half opacity with a white glyph; every live face
    // but the scratchlist park is the theme's `bg-black text-white` pair.
    val fill = when (face) {
        ComposerPrimaryFace.Sending, ComposerPrimaryFace.Disabled -> Color(0xFFC0C0C0).copy(alpha = 0.5f)
        ComposerPrimaryFace.ScratchlistSend -> ScratchlistAmber
        ComposerPrimaryFace.DictationBusy, ComposerPrimaryFace.DictationRecording,
        ComposerPrimaryFace.Send, ComposerPrimaryFace.Microphone,
        ComposerPrimaryFace.VoiceConnecting, ComposerPrimaryFace.VoiceConnected -> tokens.button
    }
    val onFill = when (face) {
        ComposerPrimaryFace.Sending, ComposerPrimaryFace.Disabled, ComposerPrimaryFace.ScratchlistSend -> Color.White
        ComposerPrimaryFace.DictationBusy, ComposerPrimaryFace.DictationRecording,
        ComposerPrimaryFace.Send, ComposerPrimaryFace.Microphone,
        ComposerPrimaryFace.VoiceConnecting, ComposerPrimaryFace.VoiceConnected -> tokens.buttonText
    }
    val sendLabel = stringResource(
        if (state.routesToScratchlist) R.string.chat_composer_send_to_scratchlist else R.string.chat_composer_send,
    )
    // The call's two faces carry the words the toolbar's mic uses for the same
    // states ([MicButton]): one toggle, one wording, wherever it is tapped.
    val label = when (face) {
        ComposerPrimaryFace.Sending, ComposerPrimaryFace.Send, ComposerPrimaryFace.ScratchlistSend, ComposerPrimaryFace.Disabled -> sendLabel
        ComposerPrimaryFace.DictationBusy, ComposerPrimaryFace.VoiceConnecting -> stringResource(R.string.chat_composer_voice_connecting)
        ComposerPrimaryFace.DictationRecording -> stringResource(R.string.chat_composer_stop_recording)
        ComposerPrimaryFace.VoiceConnected -> stringResource(R.string.chat_voice_assistant_stop)
        ComposerPrimaryFace.Microphone -> stringResource(R.string.chat_composer_mic)
    }
    // The live faces' taps (web `handleClick`: voice active → stop, text → send, voice → start).
    val onTap: (() -> Unit)? = when (face) {
        ComposerPrimaryFace.Send, ComposerPrimaryFace.ScratchlistSend -> onSend
        ComposerPrimaryFace.DictationBusy -> null
        // Both call faces tap into the one toggle: a call that is still
        // connecting can be given up as readily as a connected one ended.
        ComposerPrimaryFace.VoiceConnecting, ComposerPrimaryFace.VoiceConnected -> onVoiceCallToggle
        ComposerPrimaryFace.DictationRecording, ComposerPrimaryFace.Microphone -> onDictationToggle
        ComposerPrimaryFace.Sending, ComposerPrimaryFace.Disabled -> null
    }

    Box(modifier) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .width(ComposerPrimaryWidth)
                .height(ComposerPrimaryHeight)
                .clip(RoundedCornerShape(ComposerCornerRadius))
                .background(fill)
                .testTag("composer-primary")
                .combinedClickable(
                    enabled = onTap != null,
                    onClick = { onTap?.invoke() },
                    // Steering cannot coexist with the park routing (the web
                    // interceptor runs before any intent handling), nor with
                    // a take in flight (web: the dictation branch reads `intent === 'default'`).
                    onLongClick = if (face == ComposerPrimaryFace.Send && state.canSteer && !state.routesToScratchlist) {
                        { steerMenuOpen = true }
                    } else {
                        null
                    },
                )
                .semantics(mergeDescendants = true) {
                    contentDescription = label
                    role = Role.Button
                    if (onTap == null) disabled()
                },
        ) {
            when (face) {
                ComposerPrimaryFace.Sending -> CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = onFill)
                ComposerPrimaryFace.DictationBusy, ComposerPrimaryFace.VoiceConnecting ->
                    // web `LoadingIcon`: 16px, two arcs, spinning.
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = onFill)
                // web `VoiceAssistantIcon`: the toolbar mic's own glyph, at its 18px.
                ComposerPrimaryFace.Microphone -> Icon(HapiIcons.VoiceAssistant, contentDescription = null, tint = onFill, modifier = Modifier.size(18.dp))
                // web `StopIcon` — the recording take's and the voice call's alike.
                ComposerPrimaryFace.DictationRecording, ComposerPrimaryFace.VoiceConnected ->
                    Icon(HapiIcons.Stop, contentDescription = null, tint = onFill, modifier = Modifier.size(16.dp))
                ComposerPrimaryFace.ScratchlistSend, ComposerPrimaryFace.Send, ComposerPrimaryFace.Disabled ->
                    // web `SendIcon`: a 16px arrow, stroked at 2.5.
                    Icon(HapiIcons.Send, contentDescription = null, tint = onFill, modifier = Modifier.size(16.dp))
            }
        }
        if (face == ComposerPrimaryFace.Send) {
            HapiActionMenu(expanded = steerMenuOpen, onDismissRequest = { steerMenuOpen = false }) {
                HapiActionMenuRow(
                    text = { Text(stringResource(R.string.chat_send_steer)) },
                    onClick = {
                        steerMenuOpen = false
                        onSendSteer()
                    },
                )
            }
        }
    }
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun ChatComposerPreview() {
    HapiTheme {
        Surface {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ChatComposer(
                    state = ComposerUiState(text = "", isSending = false, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Idle,
                )
                ChatComposer(
                    state = ComposerUiState(text = "", isSending = false, canSteer = true),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    onAddAttachment = {},
                    dictation = DictationState.Idle,
                )
                ChatComposer(
                    state = ComposerUiState(
                        text = "Run the tests and summarize failures\nThen propose the smallest safe fix.",
                        isSending = false,
                        canSteer = true,
                    ),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Idle,
                )
                ChatComposer(
                    state = ComposerUiState(text = "Sending…", isSending = true, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    onAddAttachment = {},
                    attachments = listOf(
                        ComposerAttachmentUi(
                            id = "a1",
                            filename = "screenshot.png",
                            mimeType = "image/png",
                            sizeBytes = 1_843_200,
                            previewBytes = null,
                            status = ComposerAttachmentStatus.Ready,
                        ),
                    ),
                )
                // The web's row with a turn running: the abort button lit, the
                // scratchlist toggle with a count.
                ChatComposer(
                    state = ComposerUiState(
                        text = "Draft worth parking before closing the tab",
                        isSending = false,
                        canSteer = true,
                    ),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    onAddAttachment = {},
                    onOpenSettings = {},
                    dictation = DictationState.Idle,
                    scratchlistCount = 3,
                    onToggleScratchlist = {},
                )
                ChatComposer(
                    state = ComposerUiState(
                        text = "Holding this thought until the tests pass",
                        isSending = false,
                        canSteer = false,
                        routesToScratchlist = true,
                    ),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    scratchlistCount = 120,
                    onToggleScratchlist = {},
                )
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun AttachmentChipsComposerPreview() {
    HapiTheme {
        Surface {
            ChatComposer(
                state = ComposerUiState(text = "", isSending = false, canSteer = true),
                onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                onAddAttachment = {},
                attachments = listOf(
                    ComposerAttachmentUi(
                        id = "up",
                        filename = "IMG_20260818_133702.jpg",
                        mimeType = "image/jpeg",
                        sizeBytes = 2_411_000,
                        previewBytes = null,
                        status = ComposerAttachmentStatus.Uploading,
                    ),
                    ComposerAttachmentUi(
                        id = "ok",
                        filename = "build-log.txt",
                        mimeType = "text/plain",
                        sizeBytes = 48_500,
                        previewBytes = null,
                        status = ComposerAttachmentStatus.Ready,
                    ),
                    ComposerAttachmentUi(
                        id = "bad",
                        filename = "trace.bin",
                        mimeType = "application/octet-stream",
                        sizeBytes = 9_000_000,
                        previewBytes = null,
                        status = ComposerAttachmentStatus.Failed,
                    ),
                ),
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun RecordingComposerPreview() {
    HapiTheme {
        Surface {
            Column {
                // The primary as the web's `UnifiedButton` runs through a take:
                // empty + idle (mic), recording (Stop, the round Send beside it),
                // transcribing (spinner, Send waits), then a draft typed meanwhile.
                ChatComposer(
                    state = ComposerUiState(text = "", isSending = false, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Idle,
                )
                ChatComposer(
                    state = ComposerUiState(text = "", isSending = false, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Recording(startedAtMs = System.currentTimeMillis() - 42_000, partial = "ship the"),
                )
                ChatComposer(
                    state = ComposerUiState(text = "", isSending = false, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Transcribing,
                )
                ChatComposer(
                    state = ComposerUiState(text = "Draft while the take records", isSending = false, canSteer = false),
                    onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                    dictation = DictationState.Recording(startedAtMs = System.currentTimeMillis() - 3_000),
                )
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun SlashDropdownComposerPreview() {
    HapiTheme {
        Surface {
            ChatComposer(
                state = ComposerUiState(text = "/co", isSending = false, canSteer = false),
                onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                dictation = DictationState.Idle,
                slashSuggestions = listOf(
                    SlashCommand(
                        name = "compact",
                        description = "Clear conversation history but keep a summary in context",
                        source = "builtin",
                    ),
                    SlashCommand(
                        name = "context",
                        description = "Visualize current context usage as a colored grid",
                        source = "builtin",
                    ),
                    SlashCommand(name = "code-review", description = null, source = "project"),
                ),
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun MentionDropdownComposerPreview() {
    HapiTheme {
        Surface {
            ChatComposer(
                state = ComposerUiState(text = "@ref", isSending = false, canSteer = false),
                onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                dictation = DictationState.Idle,
                mentionSuggestions = listOf(
                    MentionSuggestion.SessionMention(
                        id = "3f9d2c1b8e7a4d60",
                        title = "Refactor auth flow",
                        key = "session:3f9d2c1b8e7a4d60",
                        label = "@Refactor auth flow",
                        description = "Session · 3f9d2c1b",
                    ),
                    MentionSuggestion.FileMention(
                        key = "@docs/auth.md",
                        label = "@auth.md",
                        description = "docs/auth.md",
                        insertText = "@docs/auth.md",
                    ),
                ),
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun ScheduledComposerPreview() {
    HapiTheme {
        Surface {
            ChatComposer(
                state = ComposerUiState(
                    text = "Wrap up the release notes and ping me",
                    isSending = false,
                    canSteer = false,
                ),
                onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = {},
                pendingSchedule = PendingSchedule.Preset("+30m"),
                onScheduleSelected = {},
                onClearSchedule = {},
                dictation = DictationState.Idle,
            )
        }
    }
}
