import Foundation
import HapiProtocol
import Observation

/// Per-session chat interaction engine (A-M3ab) — the iOS counterpart of the
/// Android `ChatViewModel`'s interaction half, kept in HapiKit so the whole
/// surface runs under `swift test`:
///
/// - **Composer** (``composer``/``setComposerText(_:)``/``sendMessage(as:)``):
///   optimistic send (`appendOptimistic` → POST → status settle), queue by
///   default with an explicit long-press steer intent
///   (`messageDelivery.ts` semantics), failed rows retried via
///   ``retryFailedMessage(localId:)`` (steer degrades to queue —
///   `getRetryDeliveryMode`); `session_inactive` (409) auto-resumes once and
///   retries, following a superseding session id with a window seed + draft
///   move + ``ChatInteractionEvent/sessionSuperseded(sessionId:)``. Drafts
///   persist per session via ``ChatDrafts`` (debounced, flushed on
///   ``deactivate()``).
/// - **Attachments** (``attachments``, a ``ComposerAttachments`` tray —
///   A-M3f): picks are prepared app-side (`AttachmentPreparer`, policy in
///   ``AttachmentPolicy``), upload on add, and the Ready set rides
///   `SendMessageRequest.attachments` — the optimistic row carries the
///   metadata so bubbles render thumbnails before the SSE echo. An unsettled
///   chip blocks the send with a notice; attachments-only sends post empty
///   text (wire: text OR attachments). ``appendDictatedText(_:)`` is the
///   dictation hand-off (A-M3f voice).
/// - **Queued bar** (``queuedRows``): uninvoked sends, web sort order
///   (immediate by submission, then scheduled by fire time), with Cancel
///   (optimistic DELETE; an `invoked` answer ingests the authoritative row as
///   sent), Edit (cancel + prefill, newer-draft guard) and Steer — one
///   in-flight queued operation at a time.
/// - **Permissions** (``resolvePermission(requestId:action:)``): flavor-exact
///   approve/deny bodies (`permissionApproveBody`), optimistic
///   ``PermissionRowOverride``s settled by the agentState patch (the
///   published ``permissionOverrides`` prunes rows whose request left
///   `agentState.requests`); hub 404/409 → benign "already handled".
/// - **Config** (``config``/``setPermissionMode(_:)``/``setModel(_:)``/
///   ``setEffort(_:)``/``setCollaborationMode(_:)``/``loadModelOptions()``): catalog pickers with
///   optimistic detail updates, rolled forward to server truth on error;
///   codex model catalog fetched per session.
/// - **Lifecycle** (``renameSession(_:)``/``deleteSession()``/
///   ``reopenSession()``): store-side optimistic rename/delete; a
///   superseding reopen follows the send-resume hand-off.
///
/// `@Observable` computed surfaces (``composer``, ``queuedRows``, ``config``,
/// ``permissionOverrides``) read the observable `SessionListStore` and this
/// class's own observable storage, so SwiftUI tracks them without any push
/// plumbing; the one push input — window state — arrives through the window
/// controller's state stream started by ``activate()``.
@MainActor @Observable
public final class ChatInteractor {
    public let sessionId: String

    /// Composer attachment tray (A-M3f). The screen feeds prepared picks in
    /// and renders `attachments.items`; ``sendMessage(as:)`` consumes the
    /// Ready set. Lives with this interactor, or is handed to its replacement
    /// when upload recovery changes the session ID. See the tray's own docs
    /// for discard-on-deallocation semantics.
    public let attachments: ComposerAttachments
    public let mentionFiles: ComposerMentionFiles

    // MARK: Observable storage

    /// Composer text (owned here so drafts and edit-prefill flow through it).
    public private(set) var composerText = ""
    /// A send (or its resume recovery) is in flight.
    public private(set) var isSending = false
    /// Latest window state (feeds ``queuedRows``).
    public private(set) var windowState: MessageWindowState?
    /// Codex model catalog load state (feeds ``config``).
    public private(set) var codexModels: CodexModelsState = .idle
    /// Discovered-agent model catalog (feeds ``config``).
    public private(set) var agentModels: AgentCatalogLoadState = .idle
    /// Grok/opencode in-session effort options (feeds ``config``).
    public private(set) var agentEfforts: ReasoningEffortOptionsResponse?
    /// `GET /slash-commands` result: nil until loaded; a failure retries on
    /// the next `/` or Hermes catalog revision change.
    private var slashCommandsFetched: (revision: String?, commands: [SlashCommand])?
    @ObservationIgnored private var slashCommandsLoading: (revision: String?, requestId: Int, task: Task<Void, Never>)?
    @ObservationIgnored private var slashCommandsRequestId = 0
    @ObservationIgnored private var lastObservedSlashState: (open: Bool, revision: String?)?
    /// One config POST at a time (compare-and-set, like the Android
    /// `configOpPending`); exposed so the sheet can render a busy state.
    public private(set) var configOpPending = false
    /// One delete/reopen at a time (the Android `sessionOpPending`).
    public private(set) var sessionOpPending = false
    /// One fork/rewind at a time (web `historyActionPending`).
    public private(set) var historyActionPending = false
    /// A rewind the hub refused as an ambiguous native boundary; the
    /// screen offers a fork from the same point instead.
    public private(set) var rewindForkFallbackLocalId: String?

    /// Send time for the next chat send; cleared once that send dispatches.
    public private(set) var pendingSchedule: PendingSchedule?

    /// Local focus intent, observed by the composer without changing its draft.
    public private(set) var composerFocusRequest = 0
    public private(set) var composerDestination: ComposerDestination = .chat
    public private(set) var scratchlistBusy = false
    public private(set) var scratchlistError: String?
    public private(set) var scratchlistErrorDestination: ComposerDestination?
    public private(set) var scratchlistEntryErrors: [String: String] = [:]
    public private(set) var queuedScratchlistEntries: Set<String> = []
    private var parkAttempt: (text: String, attachments: [ComposerAttachmentSnapshot], id: String)?
    private struct ScratchlistQueueAttempt {
        let entry: ScratchlistEntry
        let localId: String
        let target: String
        let attachments: [AttachmentMetadata]
    }
    private var scratchlistQueueAttempts: [String: ScratchlistQueueAttempt] = [:]
    private var scratchlistSendTarget: String?
    // Screen-owned, not row-local: recycled plan cards retain operation state.
    private var pendingCodexPlanId: String?
    private var implementedCodexPlanIds: Set<String> = []
    private var continuedCodexPlanIds: Set<String> = []
    private var codexPlanErrors: [String: String] = [:]

    private var queuedOpPending = false
    /// Sends dispatched while the agent was idle: the CLI consumes them right
    /// away, so they render in the thread instead of flashing through the
    /// queued bar while `invokedAt` is still null. Each entry expires
    /// ``directSendGrace`` after the POST settles; a row still uninvoked by
    /// then is genuinely waiting and moves to the bar.
    public private(set) var directSendLocalIds: Set<String> = []
    private let directSendGrace: Duration
    /// Raw override map; the published view prunes settled requests.
    private var overridesStore: [String: PermissionRowOverride] = [:]

    /// One-shot effects: renavigation on supersede, toast notices. Set by the
    /// owning screen model; replaced wholesale on re-activation.
    @ObservationIgnored public var onEvent: (@MainActor (ChatInteractionEvent) -> Void)?

    /// ``directSendLocalIds`` changed; the screen re-runs the thread pipeline.
    @ObservationIgnored public var onDirectSendsChanged: (@MainActor () -> Void)?

    /// The host defers source-session removal while /resume is in flight,
    /// and retains the tray before navigating to a replacement session.
    @ObservationIgnored public var onAttachmentSessionRecovery: (@MainActor (Bool) -> Void)?
    @ObservationIgnored public var onAttachmentSessionSuperseded: (@MainActor (String, ChatInteractor) -> Void)?

    // MARK: Wiring

    private let api: APIClient
    private let sessionStore: SessionListStore
    private let machineStore: MachineStore?
    private let windows: MessageWindowControllers
    private let drafts: (any ChatDrafts)?
    private let draftSaveDebounce: Duration
    private let now: () -> Int
    /// Web `makeClientSideId('local')` twin; injectable for deterministic tests.
    private let makeLocalId: () -> String

    @ObservationIgnored private var controller: MessageWindowController?
    @ObservationIgnored private var statesTask: Task<Void, Never>?
    @ObservationIgnored private var draftTask: Task<Void, Never>?
    @ObservationIgnored private var isActive = false

    public init(
        sessionId: String,
        api: APIClient,
        sessionStore: SessionListStore,
        windows: MessageWindowControllers,
        drafts: (any ChatDrafts)? = nil,
        machineStore: MachineStore? = nil,
        attachments: ComposerAttachments? = nil,
        draftSaveDebounce: Duration = .milliseconds(300),
        directSendGrace: Duration = .seconds(5),
        now: @escaping () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
        makeLocalId: @escaping () -> String = { "local-\(UUID().uuidString)" }
    ) {
        self.sessionId = sessionId
        self.api = api
        self.sessionStore = sessionStore
        self.machineStore = machineStore
        self.mentionFiles = ComposerMentionFiles { query in
            try await api.searchSessionFiles(sessionId: sessionId, query: query, limit: 50)
        }
        self.windows = windows
        self.drafts = drafts
        self.draftSaveDebounce = draftSaveDebounce
        self.directSendGrace = directSendGrace
        self.now = now
        self.makeLocalId = makeLocalId
        self.attachments = attachments ?? ComposerAttachments(api: api, sessionId: sessionId)
        self.attachments.resumeInactiveSession = { [weak self] source in
            guard let self else { throw CancellationError() }
            return try await self.resumeForAttachmentUpload(from: source)
        }
    }

    /// Like text-send recovery, but preserve the entire unsent composer. The
    /// tray single-flights concurrent 409s and retries each upload only once.
    private func resumeForAttachmentUpload(from source: String) async throws -> String {
        onAttachmentSessionRecovery?(true)
        defer { onAttachmentSessionRecovery?(false) }
        let target = try await api.resumeSession(id: source, permissionMode: sessionStore.detail(for: source)?.permissionMode)
        if target != source {
            await windows.seed(fromSessionId: source, toSessionId: target)
            flushPendingDraft()
            drafts?.move(fromSessionId: source, toSessionId: target)
        }
        scratchlistSendTarget = target
        attachments.retarget(to: target)
        sessionStore.updateDetailLocal(target) { $0.active = true }
        sessionStore.scheduleRefresh()
        if target != sessionId {
            // Store the live tray before the event: navigation constructs a
            // new interactor, while pending uploads still belong to this tray.
            onAttachmentSessionSuperseded?(target, self)
            emit(.sessionSuperseded(sessionId: target))
        }
        return target
    }

    /// Read at replacement-screen creation, not at /resume completion: the
    /// user may still type before navigation runs. Cancel the source's draft
    /// debounce so it cannot later resurrect a draft cleared by the new chat.
    public func prepareComposerHandoff() -> (attachments: ComposerAttachments, text: String) {
        flushPendingDraft()
        return (attachments, composerText)
    }

    // MARK: - Lifecycle (paired with the screen's appear/disappear)

    /// Opens the window, restores the draft, verifies optimistic queued rows
    /// against the hub (web queued-state reconciliation on chat open), and
    /// starts observing window state for the queued bar. Idempotent.
    public func activate() {
        guard !isActive else { return }
        isActive = true
        observeSlashCatalogRevision()
        statesTask = Task { [weak self] in
            guard let self else { return }
            let controller = await self.windows.open(sessionId: self.sessionId)
            guard self.isActive, !Task.isCancelled else { return }
            self.controller = controller
            self.restoreDraft()
            // Reconcile begins with a draining tail sync, so it also covers
            // the catch-up the Android start() runs first.
            Task { try? await controller.reconcileQueuedState() }
            let states = await controller.states()
            for await state in states {
                guard !Task.isCancelled else { return }
                self.windowState = state
            }
        }
    }

    /// Stops window observation and flushes a pending debounced draft save
    /// (the web analogue is the beforeunload persist). In-flight sends and
    /// queued/config operations run to completion. Idempotent.
    public func deactivate() {
        guard isActive else { return }
        isActive = false
        statesTask?.cancel()
        statesTask = nil
        slashCommandsLoading?.task.cancel()
        slashCommandsLoading = nil
        lastObservedSlashState = nil
        flushPendingDraft()
    }

    // MARK: - Composer

    /// Composer bar state (steer offered only while a turn is active).
    public var composer: ComposerState {
        let live = currentSessionState()
        return ComposerState(
            text: composerText,
            isSending: isSending,
            canSteer: live.thinking && live.active
        )
    }

    public func setPendingSchedule(_ schedule: PendingSchedule?) {
        pendingSchedule = schedule
    }

    /// A scheduled send is text-only and queued (the hub rejects
    /// attachments and steer with `scheduledAt`); the time resolves and is
    /// validated at Send, and the schedule clears once dispatched.
    private func sendScheduled(_ schedule: PendingSchedule) {
        guard attachments.items.isEmpty else {
            emit(.notice("Scheduled messages can't include attachments — remove them or send now"))
            return
        }
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let createdAt = now()
        let scheduledAt = schedule.resolve(now: createdAt)
        switch PendingSchedule.validate(scheduledAt, now: createdAt) {
        case .past:
            emit(.notice("Scheduled time must be in the future"))
            return
        case .tooFar:
            emit(.notice("Scheduled sends can be at most 7 days ahead"))
            return
        case nil:
            break
        }
        composerText = ""
        draftTask?.cancel()
        draftTask = nil
        pendingSchedule = nil
        isSending = true
        let localId = makeLocalId()
        Task { [weak self] in
            guard let self else { return }
            self.drafts?.clear(sessionId: self.sessionId)
            await self.performSend(
                text: text,
                localId: localId,
                createdAt: createdAt,
                deliveryMode: .queue,
                attachments: nil,
                scheduledAt: scheduledAt,
                isRetry: false
            )
        }
    }

    public var mentionFlavor: String { currentFlavor() ?? "claude" }

    /// Read the live, same-hub roster on every render; file results must match
    /// the current query and flavor before they can supplement session hits.
    public func mentionSuggestions(selection: NSRange) -> [ComposerMentionSuggestion] {
        guard composerDestination == .chat,
              let query = ComposerMentionSuggestions.query(in: composerText, selection: selection) else { return [] }
        let sessions = ComposerMentionSuggestions.sessions(sessionStore.sessions, query: query.search, excluding: sessionId) { id in
            guard let id else { return String(localized: "Unknown machine") }
            let metadata = self.machineStore?.machines.first { $0.id == id }?.metadata
            let name = metadata?.displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !name.isEmpty { return name }
            return metadata?.host ?? String(id.prefix(8))
        }
        return sessions + mentionFiles.suggestions(for: .init(query: query.search, flavor: mentionFlavor))
    }

    /// Only replace the active @ range; retain surrounding text and return
    /// the caret for UIKit. The serialized reference uses ordinary draft saves.
    public func selectMention(_ suggestion: ComposerMentionSuggestion, selection: NSRange) -> NSRange? {
        guard composerDestination == .chat,
              mentionSuggestions(selection: selection).contains(suggestion),
              let edit = ComposerMentionSuggestions.inserting(suggestion, into: composerText, selection: selection) else { return nil }
        setComposerText(edit.text)
        return edit.selection
    }

    /// Slash-command dropdown rows: non-empty only while the composer is a
    /// lone `/token`; metadata names merged with the RPC list (RPC wins).
    public var slashSuggestions: [SlashCommand] {
        guard composerDestination == .chat,
              let query = SlashCommandSuggestions.query(of: composerText) else { return [] }
        let metadata = sessionStore.detail(for: sessionId)?.metadata
        let fetched = slashCommandsFetched?.revision == metadata?.hermesCatalogRevision ? slashCommandsFetched?.commands : nil
        return SlashCommandSuggestions.filter(
            SlashCommandSuggestions.merge(metadataNames: metadata?.slashCommands, fetched: fetched),
            query: query
        )
    }

    /// Dropdown tap: replace the token with `/name ` ready for arguments.
    public func selectSlashCommand(_ command: SlashCommand) {
        setComposerText("/\(command.name) ")
    }

    public func setComposerText(_ text: String) {
        // Fetch on the transition INTO slash mode (web refetches when the
        // menu opens) — never per keystroke, so a wedged CLI is not hammered.
        if SlashCommandSuggestions.query(of: text) != nil,
           SlashCommandSuggestions.query(of: composerText) == nil {
            loadSlashCommands()
        }
        composerText = text
        draftTask?.cancel()
        guard let drafts else { return }
        let sessionId = scratchlistSendTarget ?? sessionId
        let debounce = draftSaveDebounce
        // Inherits main-actor isolation, so capturing the drafts store is safe.
        draftTask = Task {
            try? await Task.sleep(for: debounce)
            guard !Task.isCancelled else { return }
            drafts.save(sessionId: sessionId, text: text)
        }
    }

    /// Submit the composer. An ordinary send (`nil`) follows the hub's
    /// follow-up default when the hub advertised one (`deliveryMode:
    /// "default"`), else durable queue; `.steer`/`.queue` are the explicit
    /// long-press intents (attachments may ride a steer, only `scheduledAt`
    /// excludes them).
    ///
    /// Ready attachments are consumed into `SendMessageRequest.attachments`;
    /// an unsettled chip (uploading/failed) blocks the send with a notice.
    /// Text may be empty when attachments exist (wire: text OR attachments).
    public func sendMessage(as mode: MessageDeliveryMode? = nil) {
        guard !isSending, !scratchlistBusy else { return }
        if composerDestination == .scratchlist {
            parkComposerDraft()
            return
        }
        let deliveryMode = mode ?? (followUpDefault == nil ? .queue : .default)
        if let schedule = pendingSchedule {
            sendScheduled(schedule)
            return
        }
        if attachments.hasUnsettled {
            emit(.notice("Attachments are still uploading — wait, or retry/remove the failed ones"))
            return
        }
        if attachments.hasScratchlistAttachments {
            sendComposerWithScratchlistAttachments(deliveryMode: deliveryMode)
            return
        }
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentMetadata = attachments.consume()
        guard !text.isEmpty || attachmentMetadata != nil else { return }
        composerText = ""
        draftTask?.cancel()
        draftTask = nil
        isSending = true
        let localId = makeLocalId()
        let createdAt = now()
        Task { [weak self] in
            guard let self else { return }
            self.drafts?.clear(sessionId: self.sessionId)
            if let target = self.scratchlistSendTarget { self.drafts?.clear(sessionId: target) }
            if attachmentMetadata == nil && (text == "/clear" || text == "/new")
                && self.sessionStore.detail(for: self.sessionId)?.metadata?.capabilities?.concurrentClients == true {
                defer { self.isSending = false }
                do {
                    let result = try await self.api.clearConversation(id: self.sessionId)
                    self.sessionStore.scheduleRefresh()
                    self.emit(.sessionSuperseded(sessionId: result.sessionId))
                } catch {
                    self.setComposerText(text)
                    self.emit(.notice(Self.errorMessage(error, fallback: "Failed to create conversation")))
                }
                return
            }
            await self.performSend(
                text: text,
                localId: localId,
                createdAt: createdAt,
                deliveryMode: deliveryMode,
                attachments: attachmentMetadata,
                scheduledAt: nil,
                isRetry: false
            )
        }
    }

    /// Dictation transcript arrived: append with a space separator (web
    /// `appendTranscript`).
    public func appendDictatedText(_ transcript: String) {
        setComposerText(appendTranscript(composerText, transcript: transcript))
    }

    /// Send an explicit prompt (e.g., formatted diff review comments) through
    /// the optimistic send pipeline without disturbing any unsent composer draft.
    /// A replacement session remains the draft's destination even if the retry fails.
    public func sendPromptText(
        _ rawText: String, as mode: MessageDeliveryMode? = nil
    ) async -> (accepted: Bool, sessionId: String) {
        guard !isSending, !scratchlistBusy else { return (false, scratchlistSendTarget ?? sessionId) }
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return (false, scratchlistSendTarget ?? sessionId) }
        let deliveryMode = mode ?? (followUpDefault == nil ? .queue : .default)
        isSending = true
        let acceptedSession = await performSend(
            text: text,
            localId: makeLocalId(),
            createdAt: now(),
            deliveryMode: deliveryMode,
            attachments: nil,
            scheduledAt: nil,
            isRetry: false
        )
        return (acceptedSession != nil, acceptedSession ?? scratchlistSendTarget ?? sessionId)
    }

    /// Screen-level notices (attachment prep failures, mic permission) ride
    /// the same event channel as interaction failures.
    public func postNotice(_ message: String) {
        emit(.notice(message))
    }

    /// Explicitly discard un-sent attachment uploads (best-effort hub
    /// deletes). The tray's deallocation does the same implicitly when the
    /// chat is left for good; attachments deliberately do not persist in
    /// drafts v1.
    public func discardAttachments() {
        attachments.discardAllDetached()
    }

    /// Tap-to-retry on a failed optimistic row: re-fires the send with the
    /// same localId. A retry cannot prove the original turn is still live —
    /// steer degrades to queue (web `getRetryDeliveryMode`).
    public func retryFailedMessage(localId: String) {
        if let attempt = scratchlistQueueAttempts.values.first(where: { $0.localId == localId }) {
            Task { await queueScratchlistEntry(attempt.entry) }
            return
        }
        guard !isSending else { return }
        isSending = true
        Task { [weak self] in
            guard let self else { return }
            let store = await self.windowController()
            let row = await store.state.messages
                .first { $0.localId == localId && $0.status == .failed }
            guard let row, let payload = Self.sendPayload(of: row) else {
                self.isSending = false
                return
            }
            await self.performSend(
                text: payload.text,
                localId: localId,
                createdAt: row.createdAt,
                deliveryMode: .queue,
                attachments: payload.attachments,
                scheduledAt: row.scheduledAt,
                isRetry: true
            )
        }
    }

    /// `POST /abort` — confirm-free stop of the active turn.
    public func abortSession() {
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.api.abortSession(id: self.sessionId)
            } catch {
                self.emit(.notice(Self.errorMessage(error, fallback: "Failed to abort")))
            }
        }
    }

    private struct SendPayload {
        let text: String
        let attachments: [AttachmentMetadata]?
    }

    /// Extract text + attachments from an optimistic user row's wire content.
    private static func sendPayload(of row: WindowMessage) -> SendPayload? {
        guard let inner = row.content.objectValue?["content"]?.objectValue,
              let text = inner["text"]?.stringValue else {
            return nil
        }
        var attachments: [AttachmentMetadata]?
        if let raw = inner["attachments"],
           let data = try? HapiJSON.encoder.encode(raw),
           let decoded = try? HapiJSON.decoder.decode([AttachmentMetadata].self, from: data),
           !decoded.isEmpty {
            attachments = decoded
        }
        return SendPayload(text: text, attachments: attachments)
    }

    @discardableResult
    private func performSend(
        text: String,
        localId: String,
        createdAt: Int,
        deliveryMode: MessageDeliveryMode,
        attachments: [AttachmentMetadata]?,
        scheduledAt: Int?,
        isRetry: Bool,
        targetSessionId: String? = nil
    ) async -> String? {
        defer { isSending = false }
        let target = targetSessionId ?? scratchlistSendTarget ?? sessionId
        // Decide before the POST: the hub flips `thinking` on as soon as it
        // queues the message, so the state afterwards says nothing.
        let direct = scheduledAt == nil && !currentSessionState().thinking
        if direct { setDirectSend(localId, true) }
        defer { if direct { expireDirectSend(localId) } }
        let store = target == sessionId ? await windowController() : await windows.open(sessionId: target)
        if isRetry {
            await store.updateStatus(localId: localId, status: .sending)
        } else {
            await store.appendOptimistic(
                localId: localId,
                text: text,
                attachments: attachments,
                scheduledAt: scheduledAt,
                deliveryMode: deliveryMode.rawValue,
                createdAt: createdAt
            )
        }
        let request = SendMessageRequest(
            text: text,
            localId: localId,
            attachments: attachments,
            scheduledAt: scheduledAt,
            deliveryMode: deliveryMode
        )
        do {
            try await api.sendMessage(sessionId: target, request)
            // SSE can report a steer (consumed or indeterminate) before the POST returns.
            await store.updateStatus(localId: localId, status: successStatus(), onlyFrom: .sending)
            return target
        } catch let error as APIError where error.status == 409 && error.code == "session_inactive" {
            return await resumeAndRetry(store: store, request: request, localId: localId, fromSessionId: target)
        } catch {
            // SSE can already have echoed/consumed the message before the HTTP request fails/times out.
            await store.updateStatus(localId: localId, status: .failed, onlyFrom: .sending)
            return nil
        }
    }

    private func setDirectSend(_ localId: String, _ isDirect: Bool) {
        let changed = isDirect
            ? directSendLocalIds.insert(localId).inserted
            : directSendLocalIds.remove(localId) != nil
        if changed { onDirectSendsChanged?() }
    }

    private func expireDirectSend(_ localId: String) {
        let grace = directSendGrace
        Task { [weak self] in
            try? await Task.sleep(for: grace)
            self?.setDirectSend(localId, false)
        }
    }

    /// Queued while a turn is active, sent otherwise (web `onMutate`).
    private func successStatus() -> MessageStatus {
        currentSessionState().thinking ? .queued : .sent
    }

    /// `session_inactive` recovery (web `resolveSessionId` semantics): one
    /// `POST /resume` with the current permission mode, then retry the send
    /// against the id the hub returns. A different id supersedes this
    /// session — seed the new window from this one, migrate the draft,
    /// retarget the optimistic row, and tell the screen to renavigate.
    private func resumeAndRetry(
        store: MessageWindowController,
        request: SendMessageRequest,
        localId: String,
        fromSessionId: String
    ) async -> String? {
        let targetSessionId: String
        do {
            targetSessionId = try await api.resumeSession(
                id: fromSessionId,
                permissionMode: sessionStore.detail(for: fromSessionId)?.permissionMode
            )
        } catch {
            await store.updateStatus(localId: localId, status: .failed, onlyFrom: .sending)
            emit(.notice("Session is inactive and could not be resumed"))
            return nil
        }

        let optimisticRow = await store.state.messages.first { $0.localId == localId }
        var targetStore = store
        if targetSessionId != fromSessionId {
            await windows.seed(fromSessionId: fromSessionId, toSessionId: targetSessionId)
            targetStore = await windows.open(sessionId: targetSessionId)
            if let optimisticRow {
                // Seeding copies rows across, but make the hand-off explicit:
                // the pending row must live in the target window only.
                await targetStore.appendOptimistic(optimisticRow)
                await store.removeMessage(localIdOrId: localId)
            }
            drafts?.move(fromSessionId: fromSessionId, toSessionId: targetSessionId)
        }

        // Resume succeeded: reflect activity locally, refresh the list row.
        sessionStore.updateDetailLocal(fromSessionId) { $0.active = true }
        sessionStore.scheduleRefresh()
        scratchlistSendTarget = targetSessionId

        var accepted = false
        do {
            try await api.sendMessage(sessionId: targetSessionId, request)
            await targetStore.updateStatus(localId: localId, status: successStatus(), onlyFrom: .sending)
            accepted = true
        } catch {
            await targetStore.updateStatus(localId: localId, status: .failed, onlyFrom: .sending)
        }
        if targetSessionId != sessionId {
            emit(.sessionSuperseded(sessionId: targetSessionId))
        }
        return accepted ? targetSessionId : nil
    }

    // MARK: - Queued bar

    /// Uninvoked sends, ordered like the web (`sortQueuedMessages`): immediate
    /// first in submission order, then scheduled by fire time.
    public var queuedRows: [QueuedMessageRow] {
        guard let windowState else { return [] }
        let session = currentSessionState()
        let queued = windowState.messages.filter {
            $0.isQueuedForInvocation && $0.localId.map(directSendLocalIds.contains) != true
        }
        let sorted = queued.enumerated().sorted { lhs, rhs in
            let lhsScheduled = lhs.element.scheduledAt != nil
            let rhsScheduled = rhs.element.scheduledAt != nil
            if lhsScheduled != rhsScheduled { return rhsScheduled }
            let lhsKey = lhs.element.scheduledAt ?? lhs.element.createdAt
            let rhsKey = rhs.element.scheduledAt ?? rhs.element.createdAt
            if lhsKey != rhsKey { return lhsKey < rhsKey }
            return lhs.offset < rhs.offset
        }.map(\.element)
        let deliveryActive = session.active && (session.thinking || currentFlavor() == "hermes")
        return sorted.map { row in
            let preview = Self.queuedPreview(row)
            let pending = row.status == .dispatching && deliveryActive
            let indeterminate = row.status == .indeterminate || (row.status == .dispatching && !pending)
            let canAct = Self.hasServerEcho(row) && !queuedOpPending && !pending
            return QueuedMessageRow(
                id: row.id,
                localId: row.localId,
                text: preview.text,
                attachmentNames: preview.attachmentNames,
                scheduledAt: row.scheduledAt,
                canAct: canAct,
                canSteer: canAct && session.thinking && row.scheduledAt == nil && !indeterminate,
                indeterminate: indeterminate
            )
        }
    }

    /// Cancel one queued message: optimistic removal, `DELETE`; an `invoked`
    /// answer means the agent already consumed it — ingest the authoritative
    /// row as sent (web `useCancelQueuedMessage`). Errors restore the row.
    public func cancelQueuedMessage(_ messageId: String) {
        Task { [weak self] in
            _ = await self?.cancelQueuedInternal(messageId)
        }
    }

    private enum CancelVerdict {
        case cancelled
        case invoked
        case busy
    }

    /// The cancel verdict, or nil on guard/error.
    private func cancelQueuedInternal(_ messageId: String) async -> CancelVerdict? {
        let store = await windowController()
        guard let row = await store.state.messages.first(where: { $0.id == messageId }),
              Self.hasServerEcho(row), !queuedOpPending else {
            return nil
        }
        queuedOpPending = true
        defer { queuedOpPending = false }
        let localId = row.localId ?? row.id
        await store.removeMessage(localIdOrId: localId)
        do {
            switch try await api.cancelMessage(sessionId: sessionId, messageId: messageId) {
            case .cancelled:
                return .cancelled
            case .invoked(let message):
                await store.applyCancelInvoked(localId: localId, message: WindowMessage(wire: message))
                return .invoked
            case .busy:
                await store.appendOptimistic(row.withDeliveryState("indeterminate"))
                try? await store.reconcileQueuedState()
                return .busy
            }
        } catch {
            await store.appendOptimistic(row)
            emit(.notice(Self.errorMessage(error, fallback: "Failed to cancel queued message")))
            return nil
        }
    }

    public func retryIndeterminateMessage(_ messageId: String) {
        guard !queuedOpPending else { return }
        queuedOpPending = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.queuedOpPending = false }
            do {
                let response = try await api.retryIndeterminateMessage(sessionId: sessionId, messageId: messageId)
                if response.status == "invoked", let message = response.message,
                   let localId = message.localId, let invokedAt = message.invokedAt {
                    await (windowController()).markConsumed(localIds: [localId], invokedAt: invokedAt)
                } else if response.status == "retried" || response.status == "already-queued",
                          let localId = response.localId {
                    await (windowController()).markRequeued(localIds: [localId])
                } else if response.status == "not-found" {
                    await (windowController()).removeMessage(localIdOrId: messageId)
                    emit(.notice("Message is no longer available"))
                } else if response.status == "retry-unavailable" {
                    emit(.notice("Delivery is still being resolved"))
                }
            } catch {
                emit(.notice(Self.errorMessage(error, fallback: "Failed to retry message")))
            }
        }
    }

    /// Edit = cancel + prefill composer (kept when the operator typed
    /// meanwhile).
    public func editQueuedMessage(_ messageId: String) {
        Task { [weak self] in
            guard let self else { return }
            let store = await self.windowController()
            guard let row = await store.state.messages.first(where: { $0.id == messageId }) else {
                return
            }
            let preview = Self.queuedPreview(row)
            let editText = preview.text.isEmpty
                ? preview.attachmentNames.joined(separator: ", ")
                : preview.text
            let composerAtEdit = self.composerText
            switch await self.cancelQueuedInternal(messageId) {
            case .cancelled:
                if self.composerText == composerAtEdit {
                    self.setComposerText(editText)
                } else {
                    self.emit(.notice("Message cancelled — kept your current draft"))
                }
            case .invoked:
                self.emit(.notice("Already delivered to the agent"))
            case .busy:
                self.emit(.notice("Delivery outcome is unknown; message remains queued"))
            case nil:
                break
            }
        }
    }

    /// Steer one queued message into the active turn. Non-optimistic: the
    /// `messages-consumed` event settles the row (web `useSteerQueuedMessage`);
    /// an `invoked` answer reconciles a missed consume.
    public func steerQueuedMessage(_ messageId: String) {
        Task { [weak self] in
            guard let self else { return }
            let store = await self.windowController()
            guard let row = await store.state.messages.first(where: { $0.id == messageId }),
                  Self.hasServerEcho(row), row.scheduledAt == nil, !self.queuedOpPending else {
                return
            }
            self.queuedOpPending = true
            defer { self.queuedOpPending = false }
            do {
                switch try await self.api.steerMessage(sessionId: self.sessionId, messageId: messageId) {
                case .failed(let error, _):
                    self.emit(.notice(error))
                case .invoked(let message):
                    if let invokedLocalId = message.localId, let invokedAt = message.invokedAt {
                        await store.markConsumed(localIds: [invokedLocalId], invokedAt: invokedAt)
                    }
                case .steered:
                    break // messages-consumed removes the row.
                }
            } catch {
                self.emit(.notice(Self.errorMessage(error, fallback: "Failed to steer message")))
            }
        }
    }

    private static func hasServerEcho(_ row: WindowMessage) -> Bool {
        row.localId == nil || row.id != row.localId
    }

    private struct QueuedPreview {
        let text: String
        let attachmentNames: [String]
    }

    private static func queuedPreview(_ row: WindowMessage) -> QueuedPreview {
        guard let normalized = normalizeDecryptedMessage(row.asDecryptedMessage),
              case .user(let text, let attachments) = normalized.content else {
            return QueuedPreview(text: "", attachmentNames: [])
        }
        return QueuedPreview(
            text: text.trimmingCharacters(in: .whitespacesAndNewlines),
            attachmentNames: attachments?.map(\.filename) ?? []
        )
    }

    /// Recent non-empty user prompts in this window (newest first) for hardware
    /// keyboard `↑`/`↓` recall. Prefers `translatedFrom` when a prompt was
    /// auto-translated so the user recalls what they actually typed.
    public var sentUserPrompts: [String] {
        guard let messages = windowState?.messages, !messages.isEmpty else { return [] }
        var prompts: [String] = []
        prompts.reserveCapacity(min(messages.count, 50))
        for row in messages.reversed() {
            if row.isQueuedForInvocation { continue }
            guard let normalized = normalizeDecryptedMessage(row.asDecryptedMessage),
                  case .user(let text, _) = normalized.content else { continue }
            let original = normalized.meta?.objectValue?["translatedFrom"]?.stringValue?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let candidate = (original?.isEmpty == false ? original : nil)
                ?? text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !candidate.isEmpty else { continue }
            if prompts.last != candidate {
                prompts.append(candidate)
                if prompts.count >= 50 { break }
            }
        }
        return prompts
    }

    // MARK: - Permissions

    /// Per-request optimistic permission state. A settled request (gone from
    /// `agentState.requests`) drops its override; a missing agentState means
    /// the detail is (re)loading, not that the requests settled — never prune
    /// on absence of evidence.
    public var permissionOverrides: [String: PermissionRowOverride] {
        prunedOverrides()
    }

    /// Raw agent flavor id (`claude`, `codex`, …); drives the permission
    /// button sets.
    public var flavor: String? {
        currentFlavor()
    }

    /// Apply one permission decision. Wire bodies match the web
    /// `PermissionFooter`/`AskUserQuestionFooter`/`RequestUserInputFooter`
    /// exactly; 404/409 from the hub mean the request already settled
    /// elsewhere — surfaced as a benign `alreadyHandled`.
    public func resolvePermission(requestId: String, action: PermissionAction) {
        overridesStore = prunedOverrides()
        guard overridesStore[requestId] == nil else { return }
        overridesStore[requestId] = .resolving
        Task { [weak self] in
            guard let self else { return }
            do {
                switch action {
                case .deny:
                    try await self.api.denyPermission(sessionId: self.sessionId, requestId: requestId)
                case .abort:
                    try await self.api.denyPermission(
                        sessionId: self.sessionId,
                        requestId: requestId,
                        decision: .abort
                    )
                default:
                    try await self.api.approvePermission(
                        sessionId: self.sessionId,
                        requestId: requestId,
                        self.approveBody(requestId: requestId, action: action)
                    )
                }
                // Success: stay `resolving`; the agentState patch clears the
                // pending request and the pruned view drops the override.
            } catch let error as APIError where error.status == 404 || error.status == 409 {
                self.overridesStore[requestId] = .alreadyHandled
                self.emit(.notice("Request was already handled"))
            } catch {
                self.overridesStore.removeValue(forKey: requestId)
                self.emit(.notice(Self.errorMessage(error, fallback: "Request failed")))
            }
        }
    }

    private func approveBody(requestId: String, action: PermissionAction) -> PermissionApproveRequest {
        let request = sessionStore.detail(for: sessionId)?.agentState?.requests?[requestId]
        return permissionApproveBody(
            action: action,
            flavor: currentFlavor(),
            toolName: request?.tool,
            arguments: request?.arguments
        )
    }

    private func prunedOverrides() -> [String: PermissionRowOverride] {
        guard !overridesStore.isEmpty else { return [:] }
        guard let agentState = sessionStore.detail(for: sessionId)?.agentState else {
            return overridesStore
        }
        let pendingIds = agentState.requests.map { Set($0.keys) } ?? []
        return overridesStore.filter { pendingIds.contains($0.key) }
    }

    // MARK: - Session config

    /// Session config sheet model (catalog-driven per flavor).
    public var config: SessionConfigState {
        buildSessionConfigState(
            detail: sessionStore.detail(for: sessionId),
            summary: sessionStore.sessions.first { $0.id == sessionId },
            codexModels: codexModels,
            agentModels: agentModels,
            agentEfforts: agentEfforts
        )
    }

    /// `POST /permission-mode` with an optimistic detail flip; server truth
    /// on error.
    public func setPermissionMode(_ mode: PermissionMode) {
        let api = api
        let sessionId = sessionId
        runConfigChange(
            optimistic: { $0.permissionMode = mode },
            call: { try await api.setPermissionMode(sessionId: sessionId, mode: mode) }
        )
    }

    /// Codex `POST /collaboration-mode`; shared terminals can edit too.
    public func setCollaborationMode(_ mode: CodexCollaborationMode) {
        let config = config
        guard config.canChangeCollaborationMode, mode != (config.collaborationMode ?? .default) else { return }
        let api = api
        let sessionId = sessionId
        runConfigChange(
            optimistic: { $0.collaborationMode = mode },
            call: { try await api.setCollaborationMode(sessionId: sessionId, mode: mode) }
        )
    }

    /// `POST /model` — nil clears back to the agent default. Pi switches
    /// with a `{provider, modelId}` reference; grok/opencode efforts are
    /// per model, so their options reload afterwards.
    public func setModel(_ model: String?) {
        let api = api
        let sessionId = sessionId
        let agent = currentFlavor().map(AgentFlavor.init(rawValue:))
        var selection = model.map(ModelSelection.id)
        var reference: PiModelReference?
        if agent == .pi, let model, case .loaded(let response) = agentModels,
           let row = AgentModelCatalog.selectedModel(response, flavor: .pi, value: model),
           let provider = row.provider {
            reference = PiModelReference(provider: provider, modelId: row.modelId)
            selection = .catalogReference(provider: provider, modelId: row.modelId)
        }
        let wireSelection = selection
        runConfigChange(
            optimistic: { session in
                if let reference {
                    session.model = reference.modelId
                    session.metadata?.piSelectedModel = reference
                } else {
                    session.model = model
                }
            },
            call: { try await api.setModel(sessionId: sessionId, model: wireSelection) },
            onSuccess: { [weak self] in
                if agent == .grok || agent == .opencode { self?.loadEffortOptions(force: true) }
            }
        )
    }

    /// Effort switch, flavor-routed: claude → `POST /effort`; codex/opencode
    /// → `POST /model-reasoning-effort`. Nil clears.
    public func setEffort(_ effort: String?) {
        let flavor = currentFlavor()
        let usesReasoningEffort = flavor == "codex" || flavor == "opencode"
        let api = api
        let sessionId = sessionId
        runConfigChange(
            optimistic: { session in
                if usesReasoningEffort {
                    session.modelReasoningEffort = effort
                } else {
                    session.effort = effort
                }
            },
            call: {
                if usesReasoningEffort {
                    try await api.setModelReasoningEffort(
                        sessionId: sessionId,
                        modelReasoningEffort: effort
                    )
                } else {
                    try await api.setEffort(sessionId: sessionId, effort: effort)
                }
            }
        )
    }

    /// Fetch the model catalog for the picker: codex per session, the
    /// discovered agents per session (agy per machine), plus grok/opencode
    /// effort options. Live sessions only for discovered agents; grok and
    /// copilot also skip terminal-controlled ones (web query gates).
    public func loadModelOptions() {
        if let flavor = currentFlavor(), flavor != "codex" {
            loadAgentModels(AgentFlavor(rawValue: flavor))
            return
        }
        guard currentFlavor() == "codex" else { return }
        switch codexModels {
        case .loading, .loaded:
            return
        case .idle, .failed:
            break
        }
        codexModels = .loading
        Task { [weak self] in
            guard let self else { return }
            do {
                let response = try await self.api.sessionCodexModels(sessionId: self.sessionId)
                if response.success, let models = response.models {
                    self.codexModels = .loaded(models)
                } else {
                    self.emit(.notice(response.error ?? "Failed to load models"))
                    self.codexModels = .failed
                }
            } catch {
                self.emit(.notice(Self.errorMessage(error, fallback: "Failed to load models")))
                self.codexModels = .failed
            }
        }
    }

    private func loadAgentModels(_ agent: AgentFlavor) {
        guard AgentModelCatalog.scope(for: agent) != nil, catalogQueriesAllowed(agent) else { return }
        loadEffortOptions(force: false)
        switch agentModels {
        case .loading, .loaded:
            return
        case .idle, .failed:
            break
        }
        let machineId = sessionStore.detail(for: sessionId)?.metadata?.machineId
            ?? sessionStore.sessions.first { $0.id == sessionId }?.metadata?.machineId
        // agy has no session route; its catalog is the machine's.
        if agent == .agy, machineId == nil { return }
        agentModels = .loading
        Task { [weak self] in
            guard let self else { return }
            do {
                let response = if agent == .agy, let machineId {
                    try await self.api.machineAgentModels(machineId: machineId, flavor: .agy)
                } else {
                    try await self.api.sessionAgentModels(sessionId: self.sessionId, flavor: agent)
                }
                if response.success {
                    self.agentModels = .loaded(response)
                } else {
                    self.emit(.notice(response.error ?? "Failed to load models"))
                    self.agentModels = .failed
                }
            } catch {
                self.emit(.notice(Self.errorMessage(error, fallback: "Failed to load models")))
                self.agentModels = .failed
            }
        }
    }

    /// Grok/opencode effort options; best effort (a failure hides the field).
    private func loadEffortOptions(force: Bool) {
        guard let agent = currentFlavor().map(AgentFlavor.init(rawValue:)),
              agent == .grok || agent == .opencode,
              catalogQueriesAllowed(agent),
              force || agentEfforts == nil else { return }
        Task { [weak self] in
            guard let self else { return }
            self.agentEfforts = try? await self.api.sessionReasoningEffortOptions(
                sessionId: self.sessionId,
                flavor: agent
            )
        }
    }

    private func catalogQueriesAllowed(_ agent: AgentFlavor) -> Bool {
        let detail = sessionStore.detail(for: sessionId)
        guard currentSessionState().active else { return false }
        let controlledByUser = detail?.agentState?.controlledByUser == true
            && detail?.metadata?.capabilities?.concurrentClients != true
        return !(controlledByUser && (agent == .grok || agent == .copilot))
    }

    private func runConfigChange(
        optimistic: (inout Session) -> Void,
        call: @escaping @Sendable () async throws -> Void,
        onSuccess: (@MainActor () -> Void)? = nil
    ) {
        guard !configOpPending else { return }
        configOpPending = true
        sessionStore.updateDetailLocal(sessionId, optimistic)
        Task { [weak self] in
            guard let self else { return }
            defer { self.configOpPending = false }
            do {
                try await call()
                onSuccess?()
            } catch {
                // Roll back by rolling forward to server truth (an SSE patch
                // may have moved other fields since the optimistic write).
                _ = try? await self.sessionStore.loadSessionDetail(self.sessionId)
                self.emit(.notice(Self.errorMessage(error, fallback: "Failed to update session")))
            }
        }
    }

    // MARK: - Slash commands

    private func observeSlashCatalogRevision() {
        guard isActive else { return }
        let snapshot = withObservationTracking {
            (
                open: SlashCommandSuggestions.query(of: composerText) != nil,
                revision: sessionStore.detail(for: sessionId)?.metadata?.hermesCatalogRevision
            )
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.isActive else { return }
                let previous = self.lastObservedSlashState
                self.observeSlashCatalogRevision()
                if let current = self.lastObservedSlashState,
                   current.open,
                   previous?.open != true || previous?.revision != current.revision {
                    self.loadSlashCommands()
                }
            }
        }
        lastObservedSlashState = snapshot
    }

    private func loadSlashCommands() {
        let revision = sessionStore.detail(for: sessionId)?.metadata?.hermesCatalogRevision
        if let fetched = slashCommandsFetched, fetched.revision == revision { return }
        if let loading = slashCommandsLoading, loading.revision == revision { return }
        slashCommandsLoading?.task.cancel()
        slashCommandsRequestId += 1
        let requestId = slashCommandsRequestId
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.slashCommandsLoading?.requestId == requestId {
                    self.slashCommandsLoading = nil
                }
            }
            guard let response = try? await self.api.slashCommands(sessionId: self.sessionId),
                  !Task.isCancelled,
                  self.slashCommandsRequestId == requestId,
                  self.sessionStore.detail(for: self.sessionId)?.metadata?.hermesCatalogRevision == revision,
                  response.success, let commands = response.commands else { return }
            self.slashCommandsFetched = (revision, commands)
        }
        slashCommandsLoading = (revision, requestId, task)
    }

    // MARK: - Conversation history

    private var historyCapabilities: ConversationHistoryCapabilities? {
        sessionStore.detail(for: sessionId)?.metadata?.capabilities?.conversationHistory
    }

    /// Fork from the current conversation: the agent advertises
    /// `forkCurrent`, the session is live, and no Codex turn is running
    /// (web fork-current gate).
    public var canForkCurrentConversation: Bool {
        let live = currentSessionState()
        return historyCapabilities?.forkCurrent == true && live.active
            && !(live.thinking && currentFlavor() == "codex")
    }

    /// Message-level history actions for a user message with a native
    /// history point (`metadata.conversationHistoryPoints`).
    public func historyActions(forMessageLocalId localId: String?) -> (fork: Bool, rewind: Bool) {
        guard let localId, !localId.isEmpty,
              let detail = sessionStore.detail(for: sessionId), detail.active,
              detail.metadata?.conversationHistoryPoints?[localId] == true else { return (false, false) }
        let running = detail.thinking
        let fork = historyCapabilities?.forkAtMessage == true && (!running || currentFlavor() == "codex")
        let rewind = historyCapabilities?.rewindToMessage == true && !running
        return (fork, rewind)
    }

    /// `POST /fork` (from `messageLocalId`, else the current conversation);
    /// the new session opens in place of this one.
    public func forkConversation(fromMessageLocalId localId: String? = nil) {
        guard !historyActionPending else { return }
        historyActionPending = true
        rewindForkFallbackLocalId = nil
        Task { [weak self] in
            guard let self else { return }
            defer { self.historyActionPending = false }
            do {
                let forked = try await self.api.forkConversation(sessionId: self.sessionId, messageLocalId: localId)
                self.sessionStore.scheduleRefresh()
                self.emit(.sessionSuperseded(sessionId: forked))
            } catch {
                self.emit(.notice(hubErrorMessage(error) ?? "Failed to fork conversation"))
            }
        }
    }

    /// `POST /rewind`. The hub's history event resets the message window;
    /// an ambiguous Codex boundary arms ``rewindForkFallbackLocalId``.
    public func rewindConversation(toMessageLocalId localId: String) {
        guard !historyActionPending else { return }
        historyActionPending = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.historyActionPending = false }
            do {
                try await self.api.rewindConversation(sessionId: self.sessionId, messageLocalId: localId)
                if let controller = self.controller {
                    await controller.syncTail(ensureAfterCurrent: true, allowingHistoryReset: true)
                }
            } catch let error as APIError where error.code == "ambiguous_native_boundary_fork_safe" {
                self.rewindForkFallbackLocalId = localId
            } catch {
                self.emit(.notice(hubErrorMessage(error) ?? "Failed to rewind conversation"))
            }
        }
    }

    public func dismissRewindForkFallback() {
        rewindForkFallbackLocalId = nil
    }

    // MARK: - Session lifecycle

    /// `PATCH /sessions/:id` rename — the store applies the name
    /// optimistically and rolls forward to server truth on failure.
    public func renameSession(_ name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.sessionStore.renameSession(sessionId: self.sessionId, name: trimmed)
            } catch {
                self.emit(.notice("Failed to rename session"))
            }
        }
    }

    /// Hub-wide `translateInputByDefault` (`GET /api/hub-settings`), set by
    /// the chat shell once the hub reports a translation provider.
    public var translateInputByDefault = false

    /// Hub-wide `followUpDefault` (`GET /api/hub-settings`), set by the chat
    /// shell; nil ⇒ an older hub that only understands queue/steer.
    public var followUpDefault: MessageDeliveryMode?

    /// Effective input translation: the session's explicit hub-owned
    /// `metadata.translateInput` wins; absent ⇒ the hub default (web
    /// `resolveInputTranslationEnabled`).
    public var translateInputEnabled: Bool {
        sessionStore.detail(for: sessionId)?.metadata?.translateInput ?? translateInputByDefault
    }

    /// `PATCH /sessions/:id {translateInput}` (web `SessionHeader`
    /// toggle). Optimistic on the detail; a failure (e.g. 400 when the hub
    /// has no translation provider) surfaces the hub's error as a notice.
    public func setTranslateInput(_ enabled: Bool) {
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.sessionStore.setTranslateInput(sessionId: self.sessionId, enabled: enabled)
            } catch {
                self.emit(.notice(hubErrorMessage(error) ?? "Failed to update session"))
            }
        }
    }

    /// `DELETE /sessions/:id` for an inactive session. Success removes the
    /// row and fires the store's removal callback, which closes this chat;
    /// a 409 means the session became active again.
    public func deleteSession() {
        guard !sessionOpPending else { return }
        sessionOpPending = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.sessionOpPending = false }
            do {
                try await self.sessionStore.deleteSession(sessionId: self.sessionId)
            } catch {
                self.emit(.notice(isActiveSessionConflict(error)
                    ? "Active sessions can't be deleted — archive first"
                    : "Failed to delete session"))
            }
        }
    }

    /// `POST /sessions/:id/reopen` for an inactive session. A superseding id
    /// gets the send-resume treatment: window seed + draft move +
    /// ``ChatInteractionEvent/sessionSuperseded(sessionId:)``.
    public func reopenSession() {
        guard !sessionOpPending else { return }
        sessionOpPending = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.sessionOpPending = false }
            do {
                let response = try await self.sessionStore.reopenSession(sessionId: self.sessionId)
                guard response.sessionId != self.sessionId else { return }
                await self.windows.seed(fromSessionId: self.sessionId, toSessionId: response.sessionId)
                self.flushPendingDraft()
                self.drafts?.move(fromSessionId: self.sessionId, toSessionId: response.sessionId)
                self.emit(.sessionSuperseded(sessionId: response.sessionId))
            } catch {
                self.emit(.notice(formatReopenError(error) ?? "Failed to reopen session"))
            }
        }
    }

    // MARK: - Codex plan client actions

    public func codexPlanActions(planId: String) -> CodexPlanActionState {
        let detail = sessionStore.detail(for: sessionId)
        let available = detail?.active == true
            && detail?.metadata?.flavor == "codex"
            && detail?.metadata?.capabilities?.concurrentClients == true
            && detail?.agentState?.codexPlanProposalId == planId
            && !implementedCodexPlanIds.contains(planId)
            && !continuedCodexPlanIds.contains(planId)
        return CodexPlanActionState(
            available: available,
            pending: pendingCodexPlanId == planId,
            canAct: available && pendingCodexPlanId == nil && !isSending && !configOpPending
                && detail?.thinking != true,
            error: codexPlanErrors[planId]
        )
    }

    /// One request at a time, with no optimistic message or mode switch.
    /// Refresh even on failure: another client may have consumed the proposal.
    public func implementCodexPlan(planId: String) {
        guard codexPlanActions(planId: planId).canAct else { return }
        pendingCodexPlanId = planId
        codexPlanErrors[planId] = nil
        Task { [weak self] in
            guard let self else { return }
            defer { self.pendingCodexPlanId = nil }
            do {
                try await self.api.implementCodexPlan(sessionId: self.sessionId, planId: planId)
                // Do not re-enable an accepted plan if the detail refresh fails
                // or briefly returns state from before the queue acceptance.
                self.implementedCodexPlanIds.insert(planId)
            } catch {
                let serverMessage = (error as? APIError)?.body.flatMap { body in
                    (try? HapiJSON.decoder.decode(JSONValue.self, from: Data(body.utf8)))?
                        .objectValue?["error"]?.stringValue
                }
                self.codexPlanErrors[planId] = serverMessage
                    ?? Self.errorMessage(error, fallback: "Request failed")
            }
            _ = try? await self.sessionStore.loadSessionDetail(self.sessionId)
        }
    }

    /// Continue planning dismisses this proposal’s actions and focuses the composer; it neither sends
    /// text nor resolves an approval nor changes the collaboration mode.
    public func continueCodexPlan(planId: String) {
        guard codexPlanActions(planId: planId).canAct else { return }
        continuedCodexPlanIds.insert(planId)
        codexPlanErrors[planId] = nil
        composerFocusRequest += 1
    }

    // MARK: - Internals

    private func windowController() async -> MessageWindowController {
        if let controller {
            return controller
        }
        let opened = await windows.open(sessionId: sessionId)
        controller = opened
        return opened
    }

    private func currentFlavor() -> String? {
        sessionStore.detail(for: sessionId)?.metadata?.flavor
            ?? sessionStore.sessions.first { $0.id == sessionId }?.metadata?.flavor
    }

    private struct SessionLiveState {
        let active: Bool
        let thinking: Bool
    }

    private func currentSessionState() -> SessionLiveState {
        if let detail = sessionStore.detail(for: sessionId) {
            return SessionLiveState(active: detail.active, thinking: detail.thinking)
        }
        let summary = sessionStore.sessions.first { $0.id == sessionId }
        return SessionLiveState(
            active: summary?.active ?? false,
            thinking: summary?.thinking ?? false
        )
    }

    private func restoreDraft() {
        guard let drafts, composerText.isEmpty,
              let draft = drafts.load(sessionId: sessionId), !draft.isEmpty else {
            return
        }
        composerText = draft
    }

    /// A debounced draft save cancelled by screen exit would lose the last
    /// keystrokes; persist synchronously instead (UserDefaults-backed).
    private func flushPendingDraft() {
        let pending = draftTask != nil && draftTask?.isCancelled == false
        draftTask?.cancel()
        draftTask = nil
        guard pending, let drafts else { return }
        drafts.save(sessionId: scratchlistSendTarget ?? sessionId, text: composerText)
    }

    private func emit(_ event: ChatInteractionEvent) {
        onEvent?(event)
    }

    private static func errorMessage(_ error: any Error, fallback: String) -> String {
        (error as? LocalizedError)?.errorDescription ?? fallback
    }

    // MARK: - Scratchlist (A-M4b)

    /// Per-session scratchlist store; nil ⇒ the scratchlist UI is hidden
    /// (badge 0, park no-op). Injected by `HubSession` after construction —
    /// a settable property rather than an init parameter keeps this addition
    /// purely additive. Tests substitute fakes.
    @ObservationIgnored public var scratchlist: (any SessionScratchlistStoring)?

    /// Entry count for the chat toolbar's scratchlist badge — observable
    /// through the store's own state (the Android `scratchlistCount` twin).
    public var scratchlistCount: Int {
        scratchlist?.state(sessionId).entries.count ?? 0
    }

    /// Scratchlist "To composer": insert `text` into the composer — an empty
    /// composer takes it verbatim, an existing draft keeps its words and the
    /// entry lands on a new line (the entry itself stays on the scratchlist,
    /// like the web's promote-to-composer).
    public func insertComposerText(_ text: String) {
        guard !Self.isBlank(text) else { return }
        let current = composerText
        if Self.isBlank(current) {
            setComposerText(text)
        } else {
            setComposerText(Self.trimmingTrailingWhitespace(current) + "\n" + text)
        }
    }

    public var hasComposerDraft: Bool { !Self.isBlank(composerText) || !attachments.items.isEmpty }

    public func setComposerDestination(_ destination: ComposerDestination) {
        guard !scratchlistBusy, !isSending else { return }
        composerDestination = destination
        scratchlistError = nil
        scratchlistErrorDestination = nil
    }

    public func focusComposer() { composerFocusRequest += 1 }

    public func reportScratchlistError(_ message: String) {
        scratchlistError = message
        scratchlistErrorDestination = nil
    }

    public func retryScratchlistComposerOperation() {
        switch scratchlistErrorDestination {
        case .scratchlist: parkComposerDraft()
        case .chat: sendMessage()
        case nil: scratchlistError = nil
        }
    }

    /// Capture both text and attachment identities; only clear the accepted
    /// snapshot. A retry of the same draft uses the same hub entry id.
    public func parkComposerDraft() {
        guard scratchlist != nil, !scratchlistBusy, !isSending, hasComposerDraft else { return }
        scratchlistBusy = true
        Task {
            defer { scratchlistBusy = false }
            _ = await parkCurrentDraft()
        }
    }

    private func parkCurrentDraft() async -> Bool {
        guard let scratchlist else { return false }
        let text = composerText
        scratchlistError = nil
        guard text.utf16.count <= ScratchlistCaps.maxTextLength else {
            return failPark("Drafts can contain at most 10,000 characters — shorten the text before saving")
        }
        guard !attachments.hasUnsettled else {
            return failPark("Attachments are still uploading — wait, or retry/remove the failed ones")
        }
        let snapshot = attachments.snapshot
        guard !Self.isBlank(text) || !snapshot.isEmpty else { return false }
        if parkAttempt?.text != text || parkAttempt?.attachments != snapshot {
            guard !scratchlist.state(sessionId).atCap else { return failPark("Scratchlist is full (200 entries)") }
            parkAttempt = (text, snapshot, "scratch-\(UUID().uuidString)")
        }
        let id = parkAttempt!.id
        let prepared: ScratchlistTransfer.Parked
        do {
            prepared = try await ScratchlistTransfer.preparePark(api: api, store: scratchlist, sessionId: sessionId, snapshot: snapshot)
        } catch { return failPark(error.localizedDescription) }
        guard composerText == text, attachments.snapshot == snapshot, !attachments.hasUnsettled else {
            await ScratchlistTransfer.cleanupPark(store: scratchlist, sessionId: sessionId, attachments: prepared.uploaded)
            return failPark("Your input changed — review it and try again")
        }
        switch await scratchlist.createEntry(sessionId: sessionId, text: text, attachments: prepared.attachments, entryId: id) {
        case .created(let entry):
            attachments.markScratchlistPersisted(entry.attachments)
            if composerText == text, attachments.snapshot == snapshot, !attachments.hasUnsettled {
                setComposerText("")
                attachments.discard(snapshot)
            }
            parkAttempt = nil
            // A retried POST can return the first accepted set of attachments.
            let canonicalIds = Set(entry.attachments.map(\.id))
            await ScratchlistTransfer.cleanupPark(store: scratchlist, sessionId: sessionId,
                attachments: prepared.uploaded.filter { !canonicalIds.contains($0.id) })
            emit(.notice("Draft parked to scratchlist"))
            return true
        case .atCap:
            await ScratchlistTransfer.cleanupPark(store: scratchlist, sessionId: sessionId, attachments: prepared.uploaded)
            return failPark("Scratchlist is full (200 entries)")
        case .failed:
            await ScratchlistTransfer.cleanupPark(store: scratchlist, sessionId: sessionId, attachments: prepared.uploaded)
            return failPark("Couldn't park the draft — check the hub connection")
        }
    }

    private func failPark(_ message: String) -> Bool {
        scratchlistError = message
        scratchlistErrorDestination = .scratchlist
        emit(.notice(message))
        return false
    }

    /// The caller asks for a choice when there is an existing draft. Restoring
    /// borrowed hub references is local and never resumes or sends a session.
    @discardableResult
    public func restoreScratchlistEntry(_ entry: ScratchlistEntry, choice: ScratchlistRestoreChoice = .append) async -> Bool {
        guard !scratchlistBusy, !isSending, !queuedScratchlistEntries.contains(entry.entryId) else { return false }
        scratchlistBusy = true
        defer { scratchlistBusy = false }
        scratchlistError = nil
        if choice == .parkCurrent, hasComposerDraft {
            guard await parkCurrentDraft() else { return false }
            guard !hasComposerDraft else { return failPark("Your input changed — review it and try again") }
        }
        insertComposerText(entry.text)
        attachments.restoreScratchlist(entry.attachments)
        composerDestination = .chat
        focusComposer()
        return true
    }

    /// Direct queue sends have their own immutable payload; they never consume
    /// the visible composer. Failed retries reuse the exact localId/uploads.
    @discardableResult
    public func queueScratchlistEntry(_ entry: ScratchlistEntry) async -> Bool {
        guard let scratchlist, !scratchlistBusy, !isSending else { return false }
        scratchlistBusy = true
        defer { scratchlistBusy = false }
        scratchlistEntryErrors[entry.entryId] = nil
        if queuedScratchlistEntries.contains(entry.entryId) {
            return await finishScratchlistQueue(entryId: entry.entryId, store: scratchlist)
        }
        do {
            let attempt: ScratchlistQueueAttempt
            let isRetry = scratchlistQueueAttempts[entry.entryId] != nil
            if let previous = scratchlistQueueAttempts[entry.entryId] {
                attempt = previous
            } else {
                let target = try await resolveScratchlistSendTarget(needsUpload: !entry.attachments.isEmpty)
                let staged = try await ScratchlistTransfer.prepareSend(api: api, sourceSessionId: target,
                    targetSessionId: target, snapshot: ScratchlistTransfer.snapshot(entry))
                // Stable across closing/reopening the chat and lost responses:
                // the same saved version cannot be queued twice by a retry.
                attempt = ScratchlistQueueAttempt(entry: entry, localId: "scratchlist-\(entry.entryId)-\(entry.updatedAt)",
                    target: target, attachments: staged)
                scratchlistQueueAttempts[entry.entryId] = attempt
            }
            isSending = true
            let acceptedTarget = await performSend(text: attempt.entry.text, localId: attempt.localId, createdAt: now(),
                deliveryMode: .queue, attachments: attempt.attachments.isEmpty ? nil : attempt.attachments,
                scheduledAt: nil, isRetry: isRetry, targetSessionId: attempt.target)
            guard let acceptedTarget else {
                scratchlistEntryErrors[entry.entryId] = "Couldn't queue the draft — retry"
                return false
            }
            scratchlistSendTarget = acceptedTarget
            queuedScratchlistEntries.insert(entry.entryId)
            let removed = await finishScratchlistQueue(entryId: entry.entryId, store: scratchlist)
            composerDestination = .chat
            emit(.notice(removed ? "Draft added to the send queue" : "Already queued — couldn't remove the draft. Retry removal only."))
            navigateAfterScratchlistSend()
            return removed
        } catch {
            scratchlistEntryErrors[entry.entryId] = "Couldn't prepare the attachments — retry or remove the failed files"
            return false
        }
    }

    private func finishScratchlistQueue(entryId: String, store: any SessionScratchlistStoring) async -> Bool {
        let removed = await store.deleteEntry(sessionId: scratchlistSendTarget ?? sessionId, entryId: entryId)
        if removed {
            scratchlistQueueAttempts[entryId] = nil
            queuedScratchlistEntries.remove(entryId)
            scratchlistEntryErrors[entryId] = nil
        } else {
            scratchlistEntryErrors[entryId] = "Already queued — couldn't remove the draft. Retry removal only."
        }
        return removed
    }

    private func resolveScratchlistSendTarget(needsUpload: Bool) async throws -> String {
        if let scratchlistSendTarget { return scratchlistSendTarget }
        guard needsUpload, !currentSessionState().active else { return sessionId }
        let target = try await api.resumeSession(id: sessionId, permissionMode: sessionStore.detail(for: sessionId)?.permissionMode)
        scratchlistSendTarget = target
        sessionStore.updateDetailLocal(sessionId) { $0.active = true }
        sessionStore.scheduleRefresh()
        if target != sessionId {
            await windows.seed(fromSessionId: sessionId, toSessionId: target)
            drafts?.move(fromSessionId: sessionId, toSessionId: target)
        }
        return target
    }

    private func navigateAfterScratchlistSend() {
        if let target = scratchlistSendTarget, target != sessionId { emit(.sessionSuperseded(sessionId: target)) }
    }

    private func sendComposerWithScratchlistAttachments(deliveryMode: MessageDeliveryMode) {
        let text = composerText
        let snapshot = attachments.snapshot
        isSending = true
        Task {
            defer { isSending = false }
            do {
                let target = try await resolveScratchlistSendTarget(needsUpload: true)
                let staged = try await ScratchlistTransfer.prepareSend(api: api, sourceSessionId: target,
                    targetSessionId: target, snapshot: snapshot)
                guard composerText == text, attachments.snapshot == snapshot, !attachments.hasUnsettled else {
                    for (source, staged) in zip(snapshot, staged) {
                        if case .scratchlist = source.source { _ = try? await api.deleteUpload(sessionId: target, path: staged.path) }
                    }
                    scratchlistError = "Your input changed — review it and try again"
                    scratchlistErrorDestination = .chat
                    return
                }
                setComposerText("")
                attachments.consumePrepared(snapshot)
                _ = await performSend(text: text, localId: makeLocalId(), createdAt: now(), deliveryMode: deliveryMode,
                    attachments: staged, scheduledAt: nil, isRetry: false, targetSessionId: target)
                navigateAfterScratchlistSend()
            } catch {
                scratchlistError = "Couldn't prepare the attachments — retry or remove the failed files"
                scratchlistErrorDestination = .chat
            }
        }
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func trimmingTrailingWhitespace(_ text: String) -> String {
        guard let last = text.lastIndex(where: { !$0.isWhitespace }) else { return "" }
        return String(text[...last])
    }
}
