import AVFAudio
import HapiClient
import HapiProtocol
import HapiUI
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The chat input card (A-M3a, extended in A-M3f): attachments and the
/// multiline text field grow above a fixed bottom action row. The trailing
/// primary action is stateful: Stop while a turn runs with an empty draft,
/// otherwise Send (long-press offers "Send & steer" during a turn). The card
/// also hosts dictation and attachment controls, and a `/` command list
/// above the card while the input is a lone slash token, plus selection-aware
/// `@` session/file suggestions.
struct ChatComposerView: View {
    @Environment(\.hapiTypography) private var typography
    let interactor: ChatInteractor
    /// nil ⇒ dictation unavailable (no controller wired) — mic button hidden.
    var dictation: DictationController?
    /// Folded iPhone Duo: the short outer screen keeps more transcript by
    /// letting the composer sit closer to the home indicator.
    var hugsBottomEdge = false
    /// Context-window token metrics for the circular progress meter; nil hides it.
    var contextMetrics: ContextWindowMetrics? = nil
    var onOpenContextDetails: (() -> Void)? = nil
    /// Available session skills for the composer skills picker button.
    var skills: [SkillSummary] = []
    var onOpenScratchlist: (ScratchlistEntry?, Bool) -> Void = { _, _ in }

    // Attachment pickers (the launchers live here; policy + upload live in
    // HapiKit — `AttachmentPreparer` / `ComposerAttachments`).
    @State private var attachDialogOpen = false
    @State private var photosPickerOpen = false
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var cameraOpen = false
    @State private var filePickerOpen = false
    @State private var textFocused = false
    @State private var textSelection = NSRange(location: 0, length: 0)
    @State private var isComposing = false
    @State private var preparingAttachment = false
    @State private var schedulePickerOpen = false
    @State private var fullscreenEditorOpen = false
    @State private var skillsPickerOpen = false
    @State private var hardwareKeyboard = HardwareKeyboardObserver()
    @State private var promptRecall = ComposerPromptRecall()
    @State private var applyingRecall = false
    @State private var highlightedSuggestionIndex = 0
    @State private var dismissedPopupKey: String? = nil
    // Secondary tools are bare symbols; only the primary action is a filled
    // circle (Messages / ChatGPT / Claude). Both follow Dynamic Type.
    @ScaledMetric(relativeTo: .body) private var toolGlyphSize: CGFloat = 20
    @ScaledMetric(relativeTo: .body) private var primaryDiameter: CGFloat = 32

    private var scratchlistMode: Bool { interactor.composerDestination == .scratchlist }
    private var composerPrompt: LocalizedStringKey {
        scratchlistMode ? "Keep an instruction for later…" : "Message the agent…"
    }

    private var text: Binding<String> {
        Binding(
            get: { interactor.composerText },
            set: { newValue in
                if !applyingRecall {
                    promptRecall.reset()
                }
                interactor.setComposerText(newValue)
            }
        )
    }

    /// Elevated iOS surface: white in light mode, lifted charcoal in dark
    /// mode. `secondarySystemBackground` made the whole composer read like a
    /// grouped form cell instead of a floating iOS control.
    private var composerSurfaceColor: Color {
        Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(white: 0.12, alpha: 1)
                : .white
        })
    }

    private var mentionRequest: ComposerMentionFiles.Request? {
        guard textFocused, !isComposing, !scratchlistMode,
              let query = ComposerMentionSuggestions.query(in: interactor.composerText, selection: textSelection) else { return nil }
        return .init(query: query.search, flavor: interactor.mentionFlavor)
    }

    var body: some View {
        let composer = interactor.composer
        let attachments = interactor.attachments.items
        let rawSlashSuggestions = interactor.slashSuggestions
        let rawMentionSuggestions = mentionRequest == nil ? [] : interactor.mentionSuggestions(selection: textSelection)
        let popupKey: String? = if !rawMentionSuggestions.isEmpty {
            "m:\(mentionRequest?.query ?? "")"
        } else if !rawSlashSuggestions.isEmpty {
            "s:\(interactor.composerText)"
        } else {
            nil
        }
        let popupDismissed = popupKey != nil && popupKey == dismissedPopupKey
        let mentionSuggestions = popupDismissed ? [] : rawMentionSuggestions
        let slashSuggestions = popupDismissed ? [] : rawSlashSuggestions
        let activeSuggestionCount = !mentionSuggestions.isEmpty ? mentionSuggestions.count : slashSuggestions.count
        let activeHighlight: Int? = (hardwareKeyboard.isConnected && activeSuggestionCount > 0)
            ? min(highlightedSuggestionIndex, activeSuggestionCount - 1)
            : nil
        let collapsed = isCollapsed(composer, attachments: attachments)
        VStack(spacing: 0) {
            if !mentionSuggestions.isEmpty {
                ComposerMentionList(
                    suggestions: mentionSuggestions,
                    surface: composerSurfaceColor,
                    highlightedIndex: activeHighlight
                ) { suggestion in
                    if let selection = interactor.selectMention(suggestion, selection: textSelection) {
                        textSelection = selection
                        textFocused = true
                    }
                }
                .padding(.bottom, 6)
            } else if !slashSuggestions.isEmpty {
                SlashCommandList(
                    commands: slashSuggestions,
                    surface: composerSurfaceColor,
                    highlightedIndex: activeHighlight
                ) { command in
                    interactor.selectSlashCommand(command)
                }
                .padding(.bottom, 6)
            }
            VStack(spacing: 0) {
                if scratchlistMode, let store = interactor.scratchlist {
                    ScratchlistDrawerView(store: store, sessionId: interactor.sessionId, interactor: interactor,
                        keyboardFocused: textFocused, onOpen: onOpenScratchlist)
                }
                if let error = interactor.scratchlistError {
                    ScratchlistErrorBanner(message: error,
                        actionTitle: interactor.scratchlistErrorDestination == nil ? "Dismiss" : "Retry",
                        retry: interactor.retryScratchlistComposerOperation)
                        .padding(.horizontal, 12)
                }
                if !attachments.isEmpty {
                    attachmentsRow(attachments)
                        .padding(.horizontal, 12)
                        .padding(.top, 8)
                }
                if !scratchlistMode, let schedule = interactor.pendingSchedule {
                    ScheduledSendChip(schedule: schedule) {
                        interactor.setPendingSchedule(nil)
                    }
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                }
                if let dictation, case .recording(let startedAtMs) = dictation.state {
                    RecordingChipView(
                        startedAtMs: startedAtMs,
                        audioLevels: dictation.audioLevels,
                        allowSend: !scratchlistMode,
                        onCancel: { dictation.cancel() },
                        onInsert: { dictation.stopAndInsert() },
                        onSend: { dictation.stopAndSend() }
                    )
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                } else if let dictation, let failedTake = dictation.failedTake {
                    DictationRetryBanner(
                        message: failedTake.message,
                        onRetry: { dictation.retryFailedTranscription() },
                        onDismiss: { dictation.discardFailedTranscription() }
                    )
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
                }
                // The field keeps one structural identity across the compact
                // and expanded layouts so focus survives the switch.
                let showExpandButton = !collapsed && (
                    interactor.composerText.contains("\n") || interactor.composerText.count >= 80
                )
                HStack(spacing: 0) {
                    if collapsed { addAttachmentButton }
                    ZStack(alignment: .topLeading) {
                        if interactor.composerText.isEmpty {
                            Text(composerPrompt)
                                .font(typography.bodyFont)
                                .foregroundStyle(.secondary)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                        ComposerTextView(text: text, selection: $textSelection, isFocused: $textFocused,
                            isComposing: $isComposing,
                            font: .systemFont(ofSize: typography.bodySize, weight: typography.boldText ? .semibold : .regular),
                            accessibilityLabel: scratchlistMode
                                ? String(localized: "Keep an instruction for later…") : String(localized: "Message the agent…"),
                            onReturn: {
                                handleReturn(composer, attachments: attachments,
                                             mentions: mentionSuggestions, slashCommands: slashSuggestions)
                            },
                            onArrowUp: {
                                handleArrow(delta: -1, mentions: mentionSuggestions, slashCommands: slashSuggestions)
                            },
                            onArrowDown: {
                                handleArrow(delta: 1, mentions: mentionSuggestions, slashCommands: slashSuggestions)
                            },
                            onEscape: {
                                guard let popupKey, !popupDismissed else { return false }
                                dismissedPopupKey = popupKey
                                return true
                            },
                            onPasteItems: ingest)
                    }
                    .padding(.leading, collapsed ? 2 : 14)
                    .padding(.trailing, collapsed ? 2 : (showExpandButton ? 36 : 14))
                    .padding(.top, collapsed ? 0 : 12)
                    .padding(.bottom, collapsed ? 0 : 4)
                    .overlay(alignment: .topTrailing) {
                        if showExpandButton {
                            Button {
                                textFocused = false
                                fullscreenEditorOpen = true
                            } label: {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .frame(width: 28, height: 28)
                                    .background(.fill.tertiary, in: Circle())
                            }
                            .buttonStyle(.plain)
                            .padding(.top, 8)
                            .padding(.trailing, 8)
                            .accessibilityLabel("Expand editor")
                        }
                    }
                    if collapsed {
                        if !hugsBottomEdge, let contextMetrics, let onOpenContextDetails {
                            ContextWindowRingButton(metrics: contextMetrics, onTap: onOpenContextDetails)
                        }
                        trailingActions(composer, attachments: attachments)
                    }
                }
                .padding(.horizontal, collapsed ? 4 : 0)
                .padding(.vertical, collapsed ? 4 : 0)
                if !collapsed {
                    HStack(spacing: 0) {
                        addAttachmentButton
                        if interactor.scratchlist != nil { scratchlistButton }
                        if !scratchlistMode { scheduleButton(hasAttachments: !attachments.isEmpty) }
                        if !scratchlistMode, !skills.isEmpty { skillsButton }
                        if let contextMetrics, let onOpenContextDetails {
                            ContextWindowRingButton(metrics: contextMetrics, onTap: onOpenContextDetails)
                        }
                        Spacer()
                        trailingActions(composer, attachments: attachments)
                    }
                    // 44 pt slots: a 20 pt glyph sits ~12 pt in, so 4 pt
                    // aligns it with the field's 14 pt text inset.
                    .padding(.horizontal, 4)
                    .padding(.bottom, 4)
                }
            }
            .modifier(ComposerCardSurface(fill: composerSurfaceColor))
            .animation(.snappy, value: collapsed)
        }
        .hapiReadingColumn()
        .padding(.top, 8)
        // Overlap the home-indicator safe area only while the software
        // keyboard is down; above a keyboard the normal gap applies.
        .padding(.bottom, hugsBottomEdge && !textFocused ? -8 : 8)
        .animation(.snappy, value: hugsBottomEdge && !textFocused)
        .task(id: mentionRequest) {
            await interactor.mentionFiles.load(mentionRequest)
        }
        .onChange(of: interactor.composerFocusRequest) {
            textFocused = true
        }
        .onChange(of: popupKey) { _, next in
            highlightedSuggestionIndex = 0
            if next != dismissedPopupKey {
                dismissedPopupKey = nil
            }
        }
        // Hardware keyboard: ⌘↩ sends, matching the Send button's gate.
        .background {
            Button("Send") { interactor.sendMessage() }
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(scratchlistMode || !primaryAction(composer, attachments: attachments).canSend)
                .opacity(0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .confirmationDialog("Attach", isPresented: $attachDialogOpen, titleVisibility: .visible) {
            Button("Photo library") {
                photosPickerOpen = true
            }
            if CameraCaptureView.isAvailable {
                Button("Camera") {
                    cameraOpen = true
                }
            }
            Button("Files") {
                filePickerOpen = true
            }
        }
        .sheet(isPresented: $schedulePickerOpen) {
            ScheduleTimeSheet(
                limitResetAt: { await interactor.limitResetAt(usageModel: contextMetrics?.model) },
                onSchedule: { interactor.setPendingSchedule(PendingSchedule(ms: $0)) }
            )
        }
        .sheet(isPresented: $skillsPickerOpen) {
            SessionSkillsSheet(skills: skills) { skill in
                interactor.appendDictatedText("$\(skill.name)")
                if !interactor.composerText.hasSuffix(" ") {
                    interactor.setComposerText(interactor.composerText + " ")
                }
                textFocused = true
            }
        }
        .sheet(isPresented: $fullscreenEditorOpen) {
            FullscreenComposerSheet(
                text: text,
                scratchlistMode: scratchlistMode,
                attachmentCount: attachments.count,
                canSend: scratchlistMode
                    ? (interactor.hasComposerDraft && !interactor.scratchlistBusy && !interactor.isSending && !interactor.attachments.hasUnsettled && !preparingAttachment)
                    : primaryAction(composer, attachments: attachments).canSend,
                onSubmit: {
                    HapiHaptics.medium()
                    if scratchlistMode {
                        interactor.parkComposerDraft()
                    } else {
                        interactor.sendMessage()
                    }
                }
            )
        }
        .task(id: dictation.map { ObjectIdentifier($0) }) {
            await dictation?.refreshAvailability()
        }
        .photosPicker(
            isPresented: $photosPickerOpen,
            selection: $photoSelection,
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: photoSelection) {
            let items = photoSelection
            guard !items.isEmpty else { return }
            photoSelection = []
            Task {
                for item in items {
                    await ingestPhotoItem(item)
                }
            }
        }
        .fullScreenCover(isPresented: $cameraOpen) {
            CameraCaptureView { jpeg in
                Task {
                    await handle(AttachmentPreparer.prepare(
                        data: jpeg,
                        filename: AttachmentPreparer.cameraFilename(),
                        mimeType: "image/jpeg"
                    ))
                }
            }
            .ignoresSafeArea()
        }
        // Finder/Files drags anywhere on the composer attach like a file pick.
        .onDrop(of: [.item], isTargeted: nil) { providers in
            let loadable = providers.filter(ItemProviderAttachmentLoader.canLoad)
            guard !loadable.isEmpty, !interactor.scratchlistBusy, !interactor.isSending else { return false }
            ingest(loadable)
            return true
        }
        .fileImporter(
            isPresented: $filePickerOpen,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { outcome in
            guard case .success(let urls) = outcome else { return }
            Task {
                for url in urls {
                    await handle(AttachmentPreparer.prepare(fileURL: url))
                }
            }
        }
    }

    // MARK: - Attachment ingestion

    private func ingestPhotoItem(_ item: PhotosPickerItem) async {
        let type = item.supportedContentTypes.first
        if type?.conforms(to: .audiovisualContent) == true {
            // Videos import as a temp file (capped read in the preparer) so a
            // multi-GB pick never has to fit in memory.
            guard let movie = try? await item.loadTransferable(type: PickedMovie.self) else {
                interactor.postNotice(String(localized: "Couldn't read the selected video"))
                return
            }
            let result = await AttachmentPreparer.prepare(fileURL: movie.url)
            try? FileManager.default.removeItem(at: movie.url)
            await handle(result)
            return
        }
        let naming = AttachmentPreparer.photoFilename(for: type)
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            interactor.postNotice(String(format: String(localized: "Couldn't read %@"), naming.filename))
            return
        }
        await handle(AttachmentPreparer.prepare(
            data: data,
            filename: naming.filename,
            mimeType: naming.mimeType
        ))
    }

    private func ingest(_ providers: [NSItemProvider]) {
        Task {
            for provider in providers {
                guard let copy = await ItemProviderAttachmentLoader.copy(provider) else {
                    interactor.postNotice(String(format: String(localized: "Couldn't read %@"),
                                                 provider.suggestedName ?? String(localized: "the dropped item")))
                    continue
                }
                await handle(AttachmentPreparer.prepare(fileURL: copy.fileURL))
                copy.remove()
            }
        }
    }

    private func handle(_ result: PrepareResult) async {
        switch result {
        case .ready(let prepared):
            if scratchlistMode, let store = interactor.scratchlist {
                preparingAttachment = true
                defer { preparingAttachment = false }
                let limits = await store.limits(sessionId: interactor.sessionId)
                let existing = interactor.attachments.scratchlistBudget
                let outcome = await Task.detached(priority: .userInitiated) {
                    ScratchlistAttachmentImport.prepare(data: prepared.bytes, filename: prepared.filename,
                        mimeType: prepared.mimeType, existing: existing, limits: limits)
                }.value
                switch outcome {
                case .ready(let attachment):
                    interactor.attachments.add(PreparedAttachment(filename: attachment.filename, mimeType: attachment.mimeType,
                        bytes: attachment.data, previewBytes: prepared.previewBytes), toScratchlist: true)
                case .rejected(let message): interactor.reportScratchlistError(message)
                }
            } else { interactor.attachments.add(prepared) }
        case .tooLarge(let filename, _):
            interactor.postNotice(String(format: String(localized: "%@ is over the 50 MB upload limit"), filename))
        case .unreadable(let filename):
            interactor.postNotice(String(format: String(localized: "Couldn't read %@"), filename))
        }
    }

    // MARK: - Attachment chips

    private func attachmentsRow(_ attachments: [ComposerAttachmentUI]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(attachments) { attachment in
                    ComposerAttachmentChipView(
                        attachment: attachment,
                        onRetry: { interactor.attachments.retry(attachment.id) },
                        onRemove: { interactor.attachments.remove(attachment.id) }
                    )
                    .disabled(interactor.scratchlistBusy || interactor.isSending)
                }
            }
        }
    }

    /// Opens the send-time sheet; the chip above the input clears a choice.
    /// Unavailable with attachments — the hub rejects them.
    private func scheduleButton(hasAttachments: Bool) -> some View {
        Button {
            schedulePickerOpen = true
        } label: {
            toolGlyph("clock", active: interactor.pendingSchedule != nil ? AnyShapeStyle(.tint) : nil)
        }
        .buttonStyle(.plain)
        .disabled(hasAttachments || interactor.scratchlistBusy)
        .accessibilityLabel("Schedule send")
        .accessibilityIdentifier("chat.schedule-send")
    }

    private var addAttachmentButton: some View {
        Button {
            attachDialogOpen = true
        } label: {
            toolGlyph("plus")
        }
        .buttonStyle(.plain)
        .disabled(preparingAttachment || interactor.scratchlistBusy)
        .accessibilityLabel("Add attachment")
        .accessibilityIdentifier("chat.add-attachment")
    }

    private var skillsButton: some View {
        Button {
            skillsPickerOpen = true
        } label: {
            toolGlyph("sparkles")
        }
        .buttonStyle(.plain)
        .disabled(interactor.scratchlistBusy)
        .accessibilityLabel("Skills")
        .accessibilityIdentifier("chat.skills")
    }

    private var scratchlistButton: some View {
        Button {
            interactor.setComposerDestination(scratchlistMode ? .chat : .scratchlist)
        } label: {
            toolGlyph("tray", active: scratchlistMode ? AnyShapeStyle(.orange) : nil)
            .overlay(alignment: .topTrailing) {
                if interactor.scratchlistCount > 0 {
                    Text(verbatim: interactor.scratchlistCount > 99 ? "99+" : "\(interactor.scratchlistCount)")
                        .font(.caption2.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(.white)
                        .padding(.horizontal, 4)
                        .frame(minWidth: 16, minHeight: 16)
                        .background(scratchlistMode ? AnyShapeStyle(.orange) : AnyShapeStyle(.gray), in: Capsule())
                        .offset(x: -2, y: 4)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(interactor.scratchlistBusy || interactor.isSending || preparingAttachment)
        .accessibilityLabel(String(format: String(localized: "Scratchlist (%lld)"), Int64(interactor.scratchlistCount)))
        .accessibilityValue(scratchlistMode ? String(localized: "Held — not sent") : String(localized: "Chat"))
        .accessibilityIdentifier("scratchlist.toggle")
    }

    private var parkButton: some View {
        Button { interactor.parkComposerDraft() } label: {
            HStack(spacing: 5) {
                if interactor.scratchlistBusy { ProgressView().controlSize(.small) }
                else { Image(systemName: "tray.and.arrow.down") }
                Text("Save draft").font(.subheadline.weight(.semibold))
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 38)
            .background(.orange.opacity(0.16), in: Capsule())
            .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(!interactor.hasComposerDraft || interactor.scratchlistBusy || interactor.isSending
            || interactor.attachments.hasUnsettled || preparingAttachment)
        .accessibilityIdentifier("scratchlist.park")
    }

    // MARK: - Dictation

    private func micButton(_ dictation: DictationController) -> some View {
        let recording: Bool = {
            if case .recording = dictation.state { return true }
            return false
        }()
        let busy = dictation.state == .starting || dictation.state == .transcribing
        return Button {
            toggleDictation(dictation)
        } label: {
            if busy {
                ProgressView()
                    .controlSize(.small)
                    .frame(width: 44, height: 44)
            } else {
                toolGlyph(recording ? "stop.circle" : "mic", active: recording ? AnyShapeStyle(.red) : nil)
            }
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .accessibilityLabel(recording ? String(localized: "Stop dictation") : String(localized: "Dictate"))
    }

    private func toggleDictation(_ dictation: DictationController) {
        // Stopping never needs the permission; starting checks + requests it.
        guard dictation.state == .idle else {
            HapiHaptics.light()
            dictation.toggle()
            return
        }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            HapiHaptics.light()
            dictation.toggle()
        case .denied:
            interactor.postNotice(String(localized: "Microphone access is disabled — allow it in Settings to dictate"))
        case .undetermined:
            Task {
                let granted = await AVAudioApplication.requestRecordPermission()
                if granted {
                    HapiHaptics.light()
                    dictation.toggle()
                } else {
                    interactor.postNotice(String(localized: "Microphone permission is needed for dictation"))
                }
            }
        @unknown default:
            HapiHaptics.light()
            dictation.toggle()
        }
    }

    // MARK: - Buttons

    /// Empty, unfocused chat composer: one compact row (+, field, primary
    /// action) instead of the field above a tool row. Anything in flight —
    /// a draft, chips, a schedule, recording, the scratchlist — expands it.
    private func isCollapsed(_ composer: ComposerState, attachments: [ComposerAttachmentUI]) -> Bool {
        let dictationActive: Bool = {
            guard let dictation else { return false }
            if case .recording = dictation.state { return true }
            return dictation.failedTake != nil
        }()
        return !textFocused && !scratchlistMode && composer.text.isEmpty && attachments.isEmpty
            && interactor.pendingSchedule == nil && interactor.scratchlistError == nil && !dictationActive
    }

    @ViewBuilder
    private func trailingActions(_ composer: ComposerState, attachments: [ComposerAttachmentUI]) -> some View {
        if scratchlistMode, composer.canSteer {
            Button { interactor.abortSession() } label: {
                toolGlyph("stop.circle")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop the current turn")
        }
        if let dictation, dictation.isAvailable {
            micButton(dictation)
        }
        if scratchlistMode { parkButton }
        else { primaryActionButton(composer, attachments: attachments) }
    }

    /// Hardware Return (Mac Catalyst + iPad/iPhone external keyboard): picks the
    /// highlighted suggestion, otherwise sends when the Send button would.
    /// Scratchlist drafts keep Return as a newline.
    private func handleReturn(_ composer: ComposerState, attachments: [ComposerAttachmentUI],
                              mentions: [ComposerMentionSuggestion], slashCommands: [SlashCommand]) -> Bool {
        if !mentions.isEmpty {
            let idx = min(max(0, highlightedSuggestionIndex), mentions.count - 1)
            if let selection = interactor.selectMention(mentions[idx], selection: textSelection) {
                textSelection = selection
            }
            highlightedSuggestionIndex = 0
            return true
        }
        if !slashCommands.isEmpty {
            let idx = min(max(0, highlightedSuggestionIndex), slashCommands.count - 1)
            interactor.selectSlashCommand(slashCommands[idx])
            highlightedSuggestionIndex = 0
            return true
        }
        guard !scratchlistMode else { return false }
        if primaryAction(composer, attachments: attachments).canSend {
            promptRecall.reset()
            interactor.sendMessage()
        }
        return true
    }

    private func handleArrow(
        delta: Int,
        mentions: [ComposerMentionSuggestion],
        slashCommands: [SlashCommand]
    ) -> Bool {
        let count = !mentions.isEmpty ? mentions.count : slashCommands.count
        if count > 0 {
            let current = min(max(0, highlightedSuggestionIndex), count - 1)
            highlightedSuggestionIndex = (current + delta + count) % count
            return true
        }
        guard !scratchlistMode else { return false }
        let history = interactor.sentUserPrompts
        let recalled: String? = delta < 0
            ? promptRecall.stepUp(currentText: interactor.composerText, history: history)
            : promptRecall.stepDown(history: history)
        guard let recalled else { return false }
        applyingRecall = true
        interactor.setComposerText(recalled)
        textSelection = NSRange(location: recalled.utf16.count, length: 0)
        applyingRecall = false
        return true
    }

    private func primaryAction(_ composer: ComposerState, attachments: [ComposerAttachmentUI]) -> ComposerPrimaryAction {
        let hasText = !composer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasDraft = hasText || !attachments.isEmpty
        let scheduled = interactor.pendingSchedule != nil
        // Attachments gate the send like the web: every chip must settle
        // Ready (uploading waits, failed must be retried or removed); a ready
        // tray allows an attachments-only send (wire: text or attachments).
        // A scheduled send is text-only and never steers.
        let attachmentsBusy = attachments.contains { $0.status != .ready }
        let attachmentsReady = !attachments.isEmpty && !attachmentsBusy
        let canSubmit = scheduled
            ? hasText && attachments.isEmpty && !composer.isSending
            : (hasText || attachmentsReady) && !attachmentsBusy && !composer.isSending
        return if composer.isSending {
            .sending
        } else if composer.canSteer && !hasDraft {
            .stop
        } else {
            .send(enabled: canSubmit)
        }
    }

    @ViewBuilder
    private func primaryActionButton(_ composer: ComposerState, attachments: [ComposerAttachmentUI]) -> some View {
        let scheduled = interactor.pendingSchedule != nil
        switch primaryAction(composer, attachments: attachments) {
        case .sending:
            Button {} label: {
                actionCircle(
                    background: AnyShapeStyle(.fill.tertiary),
                    foreground: AnyShapeStyle(.secondary)
                ) {
                    ProgressView()
                        .controlSize(.small)
                }
            }
            .buttonStyle(.plain)
            .disabled(true)
            .accessibilityLabel("Send")
        case .stop:
            Button {
                HapiHaptics.medium()
                interactor.abortSession()
            } label: {
                actionCircle(
                    background: AnyShapeStyle(.tint),
                    foreground: AnyShapeStyle(.white)
                ) {
                    Image(systemName: "stop.fill")
                        .font(.system(size: primaryDiameter * 0.36))
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Stop the current turn")
        case .send(let enabled):
            let label = sendLabel(enabled: enabled)
            if scheduled {
                Button {
                    HapiHaptics.medium()
                    interactor.sendMessage()
                } label: {
                    label
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityLabel("Schedule send")
            } else if composer.canSteer && enabled {
                // Tap sends (hub default, else queue); long-press picks one explicitly.
                Menu {
                    Button("Send & steer into current turn") {
                        HapiHaptics.medium()
                        interactor.sendMessage(as: .steer)
                    }
                    if interactor.followUpDefault != nil {
                        Button("Send & queue until the turn ends") {
                            HapiHaptics.medium()
                            interactor.sendMessage(as: .queue)
                        }
                    }
                } label: {
                    label
                } primaryAction: {
                    HapiHaptics.medium()
                    interactor.sendMessage()
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .accessibilityLabel("Send — long-press to steer")
            } else {
                Button {
                    HapiHaptics.medium()
                    interactor.sendMessage()
                } label: {
                    label
                }
                .buttonStyle(.plain)
                .disabled(!enabled)
                .accessibilityLabel("Send")
            }
        }
    }

    private func sendLabel(enabled: Bool) -> some View {
        actionCircle(
            background: enabled ? AnyShapeStyle(.tint) : AnyShapeStyle(.fill.tertiary),
            foreground: enabled ? AnyShapeStyle(.white) : AnyShapeStyle(.secondary)
        ) {
            Image(systemName: "arrow.up")
                .font(.system(size: primaryDiameter * 0.47, weight: .semibold))
        }
    }

    /// Bare secondary tool symbol in a 44 pt slot; `active` recolors it for
    /// a state (scheduled, held, recording) without changing its shape.
    private func toolGlyph(_ name: String, active: AnyShapeStyle? = nil) -> some View {
        Image(systemName: name)
            .font(.system(size: toolGlyphSize, weight: .medium))
            .foregroundStyle(active ?? AnyShapeStyle(.secondary))
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }

    /// The primary action (send / stop / sending): a filled circle in a
    /// 44 pt slot.
    private func actionCircle<Content: View>(
        background: AnyShapeStyle,
        foreground: AnyShapeStyle,
        @ViewBuilder content: () -> Content
    ) -> some View {
        content()
            .frame(width: primaryDiameter, height: primaryDiameter)
            .background(background, in: Circle())
            .foregroundStyle(foreground)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }
}

/// The composer floats over the transcript (bottom safe-area inset): Liquid
/// Glass on iOS 26 to match the glass navigation controls, otherwise the
/// elevated surface with a hairline edge so it separates from white rows.
private struct ComposerCardSurface: ViewModifier {
    let fill: Color

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        if #available(iOS 26.0, *) {
            // A short pill mostly refracts rather than blurs, so transcript
            // text would read through the placeholder; a partial surface
            // keeps the glass edge while damping what shows through.
            content
                .background(shape.fill(fill.opacity(0.7)))
                .clipShape(shape)
                .glassEffect(.regular, in: shape)
        } else {
            content
                .background(shape.fill(fill))
                .clipShape(shape)
                .overlay(shape.strokeBorder(Color(uiColor: .separator), lineWidth: 0.5))
                .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
        }
    }
}

private enum ComposerPrimaryAction {
    case sending
    case stop
    case send(enabled: Bool)

    var canSend: Bool {
        if case .send(true) = self { return true }
        return false
    }
}

// MARK: - Attachment chip

/// One tray chip: 36 pt thumb (image preview / MIME glyph, spinner while
/// uploading), filename + status line, ✕ to remove. A failed chip tints red
/// and taps to retry.
/// Tap inserts `/name ` for arguments. Short lists size to their rows;
/// longer ones scroll inside a bounded card.
private struct SlashCommandList: View {
    let commands: [SlashCommand]
    let surface: Color
    var highlightedIndex: Int? = nil
    let onSelect: (SlashCommand) -> Void

    var body: some View {
        ScrollViewReader { proxy in
            Group {
                if commands.count > 4 {
                    ScrollView {
                        rows
                    }
                    .frame(height: 220)
                } else {
                    rows
                }
            }
            .onChange(of: highlightedIndex) { _, next in
                guard let next, commands.indices.contains(next) else { return }
                proxy.scrollTo(commands[next].name, anchor: .center)
            }
        }
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(surface))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
        .accessibilityIdentifier("composer.slash-commands")
    }

    private var rows: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(commands.enumerated()), id: \.element.name) { index, command in
                if index > 0 {
                    Divider().padding(.leading, 12)
                }
                let isHighlighted = highlightedIndex == index
                Button {
                    onSelect(command)
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: "/\(command.name)")
                            .font(.body.monospaced())
                            .foregroundStyle(.primary)
                        if let description = command.description, !description.isEmpty {
                            Text(verbatim: description)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
                    .background(isHighlighted ? Color.accentColor.opacity(0.14) : Color.clear)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .id(command.name)
                .accessibilityIdentifier("composer.slash.\(command.name)")
            }
        }
    }
}

private func scheduledTimeLabel(_ ms: Int) -> String {
    Date(timeIntervalSince1970: Double(ms) / 1000).formatted(date: .abbreviated, time: .shortened)
}

/// The pending send time above the input, with × to send normally again.
private struct ScheduledSendChip: View {
    let schedule: PendingSchedule
    let onClear: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "clock")
            Text(String(format: String(localized: "Scheduled · %@"), scheduledTimeLabel(schedule.ms)))
                .lineLimit(1)
            Spacer(minLength: 4)
            Button(action: onClear) {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
                    .frame(minWidth: 44, minHeight: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Don't Schedule")
        }
        .font(.footnote)
        .foregroundStyle(.tint)
        .padding(.leading, 10)
        .background(.tint.opacity(0.1), in: Capsule())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.scheduled-send")
    }
}

/// Send after the usage limit resets, or at a custom time within the hub's
/// 7-day limit.
private struct ScheduleTimeSheet: View {
    @Environment(\.dismiss) private var dismiss
    /// When the session's limit resets; nil when unknown. Read on each opening.
    let limitResetAt: @MainActor () async -> Int?
    let onSchedule: (Int) -> Void
    /// The full hour closest to one hour from now.
    @State private var date = Calendar.current.dateInterval(of: .hour, for: Date().addingTimeInterval(90 * 60))?.start ?? Date()
    @State private var loadingReset = true
    @State private var sendAfterReset: Int?

    var body: some View {
        let now = Date()
        NavigationStack {
            Form {
                if loadingReset || sendAfterReset != nil {
                    Button {
                        if let sendAfterReset { schedule(sendAfterReset) }
                    } label: {
                        LabeledContent("After limit reset", value: sendAfterReset.map(scheduledTimeLabel) ?? "…")
                    }
                    .disabled(loadingReset)
                    .accessibilityIdentifier("chat.schedule-after-reset")
                }
                Section {
                    DatePicker(
                        "Custom time",
                        selection: $date,
                        in: now...now.addingTimeInterval(TimeInterval(PendingSchedule.maxDays * 24 * 60 * 60)),
                        displayedComponents: [.date, .hourAndMinute]
                    )
                    .datePickerStyle(.graphical)
                } footer: {
                    Text("Max 7 days. Requires the hub running; the CLI catches up the next time it connects after that time.")
                }
            }
            .navigationTitle("Schedule send")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Schedule") {
                        schedule(Int(date.timeIntervalSince1970 * 1000))
                    }
                }
            }
        }
        .presentationDetents([.large])
        .task {
            // 1 to 5 minutes, so sessions waiting for the same reset do not all send at once.
            sendAfterReset = await limitResetAt().map { $0 + Int.random(in: 60_000...300_000) }
                .flatMap { PendingSchedule.validate($0, now: Int(Date().timeIntervalSince1970 * 1000)) == nil ? $0 : nil }
            loadingReset = false
        }
    }

    private func schedule(_ ms: Int) {
        onSchedule(ms)
        dismiss()
    }
}

private struct ComposerAttachmentChipView: View {
    let attachment: ComposerAttachmentUI
    let onRetry: () -> Void
    let onRemove: () -> Void
    @State private var showsUploadError = false

    private var failed: Bool { attachment.status == .failed }

    var body: some View {
        HStack(spacing: 8) {
            if failed {
                Button(action: onRetry) {
                    attachmentLabel
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                attachmentLabel
            }
            if failed, attachment.errorMessage != nil {
                Button {
                    showsUploadError = true
                } label: {
                    Image(systemName: "info.circle")
                        .foregroundStyle(.red)
                        .frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Details")
                .accessibilityIdentifier("attachment.error.\(attachment.id)")
            }
            Button {
                onRemove()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(6)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(attachment.filename)")
        }
        .padding(6)
        .background(
            failed ? AnyShapeStyle(.red.opacity(0.12)) : AnyShapeStyle(.fill.tertiary),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .alert("Error", isPresented: $showsUploadError) {
            Button("Retry", action: onRetry)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(verbatim: "\(attachment.filename)\n\n\(attachment.errorMessage ?? "")")
        }
    }

    private var attachmentLabel: some View {
        HStack(spacing: 8) {
            thumb
            VStack(alignment: .leading, spacing: 0) {
                Text(attachment.filename)
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                Text(statusLine)
                    .font(.caption2)
                    .foregroundStyle(failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
                    .lineLimit(1)
            }
            .frame(maxWidth: 132, alignment: .leading)
        }
    }

    private var statusLine: String {
        switch attachment.status {
        case .uploading:
            return String(localized: "Uploading…")
        case .failed:
            return String(localized: "Failed — tap to retry")
        case .ready:
            return formatChipSize(attachment.sizeBytes)
        }
    }

    private var thumb: some View {
        ZStack {
            // Preparer-made ≤ 512 px JPEGs — cheap enough to decode inline.
            if let previewBytes = attachment.previewBytes,
               let image = UIImage(data: previewBytes) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 36, height: 36)
                    .clipped()
                    .opacity(attachment.status == .uploading ? 0.4 : 1)
            } else {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(.fill.secondary)
                    .frame(width: 36, height: 36)
                Image(systemName: attachment.mimeType.hasPrefix("image/") ? "photo" : "doc")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if attachment.status == .uploading {
                ProgressView()
                    .controlSize(.small)
            }
        }
        .frame(width: 36, height: 36)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

/// `12.3 MB` / `456 KB` / `789 B` chip size label (Android `formatChipSize`).
func formatChipSize(_ bytes: Int) -> String {
    if bytes >= 1024 * 1024 {
        return String(format: "%.1f MB", Double(bytes) / (1024.0 * 1024.0))
    }
    if bytes >= 1024 {
        return String(format: "%.0f KB", Double(bytes) / 1024.0)
    }
    return "\(bytes) B"
}

// MARK: - Recording chip

/// Live-waveform recording chip with Cancel, Insert (edit), and Send controls.
private struct RecordingChipView: View {
    let startedAtMs: Int
    let audioLevels: [Float]
    let allowSend: Bool
    let onCancel: () -> Void
    let onInsert: () -> Void
    let onSend: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { context in
            HStack(spacing: 8) {
                Circle()
                    .fill(.red)
                    .frame(width: 7, height: 7)
                Text(formatElapsed(elapsedSeconds(at: context.date)))
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(.red)
                HStack(alignment: .center, spacing: 2) {
                    ForEach(Array(audioLevels.suffix(12).enumerated()), id: \.offset) { _, level in
                        Capsule()
                            .fill(.red.opacity(0.78))
                            .frame(width: 2.5, height: max(4, CGFloat(level) * 18))
                    }
                }
                .frame(height: 18)
                .animation(.linear(duration: 0.08), value: audioLevels)
                .accessibilityHidden(true)
                Spacer(minLength: 4)
                Button(action: onCancel) {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 28, height: 28)
                        .background(.fill.tertiary, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Cancel recording")
                Button(action: onInsert) {
                    Image(systemName: "pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                        .frame(width: 28, height: 28)
                        .background(.fill.secondary, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Transcribe to composer")
                if allowSend {
                    Button(action: onSend) {
                        Image(systemName: "arrow.up")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .frame(width: 28, height: 28)
                            .background(.tint, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Transcribe and send")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(.red.opacity(0.11), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    private func elapsedSeconds(at date: Date) -> Int {
        max(0, (Int(date.timeIntervalSince1970 * 1000) - startedAtMs) / 1000)
    }
}

/// Inline recovery chip when transcription upload failed while audio is retained.
private struct DictationRetryBanner: View {
    let message: String
    let onRetry: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(.orange)
            Text(message)
                .font(.caption)
                .foregroundStyle(.primary)
                .lineLimit(2)
            Spacer(minLength: 4)
            Button("Retry", action: onRetry)
                .font(.caption.weight(.semibold))
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(4)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

/// `m:ss` elapsed-time label for the recording chip.
func formatElapsed(_ totalSeconds: Int) -> String {
    String(format: "%d:%02d", totalSeconds / 60, totalSeconds % 60)
}

/// Full-height prompt editor for long multi-line drafts.
private struct FullscreenComposerSheet: View {
    @Binding var text: String
    let scratchlistMode: Bool
    let attachmentCount: Int
    let canSend: Bool
    let onSubmit: () -> Void

    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                TextEditor(text: $text)
                    .focused($focused)
                    .font(.body)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                Divider()
                HStack(spacing: 12) {
                    if attachmentCount > 0 {
                        Label("\(attachmentCount, specifier: "%lld")", systemImage: "paperclip")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Text("\(text.count, specifier: "%lld") chars")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
            }
            .navigationTitle(scratchlistMode ? "Edit Draft" : "Compose Message")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(scratchlistMode ? "Save draft" : "Send") {
                        onSubmit()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(!canSend)
                }
            }
            .onAppear {
                focused = true
            }
        }
        .presentationDetents([.large])
    }
}

// MARK: - Video import

/// Photo-picker videos land as a temp file (`FileRepresentation`) so the
/// preparer's capped read — not a full in-memory `Data` — bounds them.
private struct PickedMovie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let ext = received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension
            let destination = FileManager.default.temporaryDirectory
                .appendingPathComponent("video-\(UUID().uuidString.prefix(8)).\(ext)")
            try FileManager.default.copyItem(at: received.file, to: destination)
            return PickedMovie(url: destination)
        }
    }
}
