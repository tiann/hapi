import Foundation
import HapiClient
import HapiProtocol
import HapiUI
import Observation
import SwiftUI
import UniformTypeIdentifiers

/// Chat top-bar state: title cascade + status dot + meta line.
struct ChatHeaderUI: Equatable {
    var title: String
    /// "Flavor · machine · worktree" meta line; nil when nothing is known.
    var subtitle: String?
    /// Raw `metadata.flavor` — drives the brand icon next to the meta line.
    var flavor: String?
    var active: Bool
    var thinking: Bool
}

/// Presentation state machine for the read-only chat screen (M2f) — the iOS
/// counterpart of the Android `ChatViewModel`'s pipeline half. It combines
/// the message window's UI state with the cached session detail (whose
/// `agentState` carries permission verdicts) and machine labels, runs the
/// reduction pipeline **off the main actor** through ``ChatPipeline``, and
/// publishes render-ready `[VisibleChatBlock]` plus header/loading state.
///
/// Recompute scheduling mirrors the web's render batching (Android's
/// `sample(100ms)`): inputs bump a revision and a single serial loop drains
/// it — the first run starts immediately, later runs coalesce to at most one
/// per ~100 ms, and because exactly one loop runs at a time every publish is
/// computed-from-latest-at-start and strictly ordered (a stale run can never
/// overwrite a newer one — the race the "detached task keyed by revision"
/// design exists to prevent).
///
/// Pipeline memoization (normalize per row instance, `previousGroups` for
/// stable group ids) lives inside ``ChatPipeline``; see its docs.
@MainActor @Observable
final class ChatModel {
    let sessionId: String

    // MARK: Published render state

    private(set) var blocks: [VisibleChatBlock] = []
    /// Tracks `blocks.isEmpty` separately so `ChatView.body` does not observe
    /// every streaming block update just to choose between empty/transcript state.
    private(set) var isEmptyBlocks = true
    /// Prebuilt message/group rows (with footers attached) updated only when
    /// `blocks` or `streamingBlockIds` change, avoiding main-thread footer
    /// construction during scroll/viewport state updates.
    private(set) var transcriptMessageRows: [TranscriptRow] = []
    private(set) var header: ChatHeaderUI
    /// Workspace root, for path display in tool cards.
    private(set) var basePath: String?
    private(set) var hasMore = false
    private(set) var isLoadingOlder = false
    private(set) var isSyncingTail = true
    /// First sync still running and nothing (snapshot included) to show yet.
    private(set) var isInitialLoading = true
    /// Initial load produced nothing and the last attempt failed.
    private(set) var loadFailed = false
    /// Tail-sync warning — the degraded banner.
    private(set) var warning: String?
    /// Active streaming agent text/reasoning block IDs at the live tail (used to
    /// defer syntax highlighting inside unclosed code fences until settled).
    private(set) var streamingBlockIds: Set<String> = []
    /// Epoch ms when the current active turn started (drives the live elapsed timer).
    private(set) var activeTurnStartedAtMs: Int?
    /// Context window token metrics derived from the reducer's latest usage.
    private(set) var contextMetrics: ContextWindowMetrics?
    /// Current session todo checklist (`Session.todos`).
    private(set) var todos: [TodoItem] = []
    /// Best-effort uncommitted git diff totals for the composer track bar.
    private(set) var gitDiffStats: SessionGitDiffStats?
    /// Skills reported by `GET /api/sessions/:id/skills` for the composer picker.
    private(set) var skills: [SkillSummary] = []
    /// Primary linked GitHub PR status chip (`GET /api/sessions/:id/external-refs`).
    private(set) var primaryPr: PrChipDisplay?
    /// Spawned peer sessions whose `groupLeaderId` points to this session.
    var groupMembers: [SessionSummary] {
        hub.sessionStore.sessions.filter { $0.metadata?.groupLeaderId == sessionId }
    }
    /// Aggregated status counts across `groupMembers`.
    var groupStatus: SessionGroupStatus {
        SessionGroups.summarizeMembers(groupMembers, isUnread: { _ in false })
    }
    /// Bumps on tail-side content changes.
    private(set) var tailRevision = 0
    private(set) var readThroughRevision: Int?
    private(set) var renderedReadState: SessionReadState?
    private var displayedReadRevision: Int?
    /// Bumps when an older page was prepended (drives scroll re-anchoring).
    private(set) var historyVersion = 0
    private(set) var historyPaging = ChatHistoryPagingState()
    private(set) var followsTail = true
    private(set) var jumpToLatestToken = 0
    private(set) var isJumpingToLatest = false
    private(set) var hasTrimmedTail = false
    private var isAwayFromBottom = false
    var showsJumpToLatest: Bool {
        isJumpingToLatest || hasTrimmedTail || (!followsTail && isAwayFromBottom)
    }
    let toolInspection = ToolInspectionState()
    private(set) var visibleSurfaces = Set<String>()
    var isInspectingContent: Bool {
        toolInspection.owner != nil || visibleSurfaces.contains {
            $0.hasPrefix("process:") || $0.hasPrefix("message:") || $0.hasPrefix("inspector:")
        }
    }

    /// Transient toast text (interaction failures/notices); auto-dismissed.
    private(set) var notice: String?
    /// Resume handed back a different session id — the view replaces its
    /// navigation entry with this one.
    private(set) var supersededSessionId: String?

    /// Delayed session-pipe notice; stable until the hub handshake arrives.
    var isReconnecting: Bool { chat.reconnectNotice.isVisible }

    // MARK: Export

    /// A hub answer that needs the user's decision before saving.
    enum ExportPrompt: Equatable {
        case warning(count: Int, limit: Int, estimatedBytes: Int)
        case tooLarge(count: Int, estimatedBytes: Int, maxBytes: Int)
    }

    private(set) var isExporting = false
    var exportPrompt: ExportPrompt?
    /// Set when the export is ready; drives the Files save panel.
    var exportDocument: SessionExportDocument?

    /// `GET /export` (web JSON download); a large export asks first and is
    /// retried with `force`.
    func exportConversation(force: Bool = false) {
        guard !isExporting else { return }
        isExporting = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.isExporting = false }
            do {
                switch try await self.hub.api.exportSession(sessionId: self.sessionId, force: force) {
                case .file(let file):
                    self.exportDocument = SessionExportDocument(file: file)
                case .warning(let count, let limit, let estimatedBytes):
                    self.exportPrompt = .warning(count: count, limit: limit, estimatedBytes: estimatedBytes)
                case .tooLarge(let count, let estimatedBytes, let maxBytes):
                    self.exportPrompt = .tooLarge(count: count, estimatedBytes: estimatedBytes, maxBytes: maxBytes)
                }
            } catch {
                self.showNotice(hubErrorMessage(error) ?? String(localized: "Failed to export conversation"))
            }
        }
    }

    func exportFinished(_ result: Result<URL, any Error>) {
        exportDocument = nil
        switch result {
        case .success:
            showNotice(String(localized: "Conversation exported"))
        case .failure(let error as CocoaError) where error.code == .userCancelled:
            break
        case .failure:
            showNotice(String(localized: "Failed to export conversation"))
        }
    }

    /// Loaded user messages with a native fork/rewind point, newest first.
    var historyPointMessages: [UserTextBlock] {
        blocks.reversed().compactMap { visible in
            guard case .block(.userText(let message)) = visible else { return nil }
            let actions = interactor.historyActions(forMessageLocalId: message.localId)
            return actions.fork || actions.rewind ? message : nil
        }
    }

    /// Early-exit check used by the toolbar menu to avoid allocating all
    /// `historyPointMessages` on every menu render.
    var hasHistoryPointMessages: Bool {
        blocks.reversed().contains { visible in
            guard case .block(.userText(let message)) = visible else { return false }
            let actions = interactor.historyActions(forMessageLocalId: message.localId)
            return actions.fork || actions.rewind
        }
    }

    /// `GET /api/features` `inputTranslation.available` (false until loaded
    /// or on an older hub). The menu toggle also shows while the session's
    /// translation is already on, so it can always be turned off.
    private(set) var inputTranslationAvailable = false
    @ObservationIgnored private var featuresTask: Task<Void, Never>?

    var showsTranslateInputToggle: Bool {
        inputTranslationAvailable || interactor.translateInputEnabled
    }

    /// Lifecycle actions need a known state: nil until the detail or the
    /// list row is loaded (the header defaults to inactive before that).
    var sessionIsActive: Bool? {
        hub.sessionStore.detail(for: sessionId)?.active
            ?? hub.sessionStore.sessions.first { $0.id == sessionId }?.active
    }

    /// Machine hosting this session, used to scope the context-sheet quotas card.
    var sessionMachineId: String? {
        hub.sessionStore.detail(for: sessionId)?.metadata?.machineId
            ?? hub.sessionStore.sessions.first { $0.id == sessionId }?.metadata?.machineId
    }

    /// Interactive shell terminal support (mirrors web `isRemoteTerminalSupported`
    /// gated on an active session).
    var canOpenShellTerminal: Bool {
        guard sessionIsActive == true else { return false }
        return hub.sessionStore.detail(for: sessionId)?.metadata?.capabilities?.terminal ?? true
    }

    /// Live Agent PTY terminal support (active PTY sessions only; mirrors web
    /// `SessionChat`'s `metadata?.startingMode === 'pty' && session.active`).
    var canViewAgentTerminal: Bool {
        guard sessionIsActive == true else { return false }
        return hub.sessionStore.detail(for: sessionId)?.metadata?.startingMode == .pty
    }

    /// Whether the Terminal action should be offered for this session.
    var canOpenTerminal: Bool {
        canOpenShellTerminal || canViewAgentTerminal
    }

    // MARK: Wiring

    private let hub: HubSession
    /// Rebuilt on every `start()` after a `stop()` — a `ChatSession` is
    /// single-use (its SSE client cannot restart), and the saved resume
    /// cursor makes the rebuild cheap. This absorbs SwiftUI's
    /// appear/disappear cycles around full-screen presentations.
    private(set) var chat: ChatSession
    /// Interaction engine (A-M3ab): composer, queued bar, permissions,
    /// config. Long-lived alongside this model; `start()`/`stop()` map to its
    /// `activate()`/`deactivate()`.
    let interactor: ChatInteractor
    /// Voice dictation (A-M3f): provider discovery + record/transcribe state
    /// machine (HapiKit) over the app-side `AVAudioRecorder` seam.
    /// Transcripts append to the composer; failures surface as notices.
    let dictation: DictationController
    @ObservationIgnored private let pipeline = ChatPipeline()
    @ObservationIgnored let mediaLoader: GeneratedMediaLoader
    @ObservationIgnored let presentationState = ChatPresentationState()
    @ObservationIgnored let markdownCache = MarkdownRenderCache()
    @ObservationIgnored private var previousMarkdownSources: Set<String> = []
    @ObservationIgnored private var lastFooterBlocks: [VisibleChatBlock] = []
    @ObservationIgnored private var cachedFooters: [String: MessageFooter] = [:]
    /// Last reduction; live text updates reuse it.
    @ObservationIgnored private var reduction: Reduction?
    @ObservationIgnored private var needsReduction = true
    /// Live text shown after the stored rows.
    @ObservationIgnored private var liveStreams: [LiveTextStream] = []
    /// Stored block id → id of the live text whose row it took over.
    @ObservationIgnored private var liveRowIDs: [String: String] = [:]
    /// Authed thumbnail/viewer loader for scratchlist attachments (A-M4b).
    @ObservationIgnored let scratchlistAttachments: ScratchlistAttachmentLoader

    /// The hub's scratchlist store, for the toolbar-badge sheet (A-M4b).
    var scratchlist: ScratchlistStore { hub.scratchlist }
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var gitDiffTask: Task<Void, Never>?
    @ObservationIgnored private var skillsTask: Task<Void, Never>?
    @ObservationIgnored private var externalRefsTask: Task<Void, Never>?
    @ObservationIgnored private var fallbackThinkingStartedAtMs: Int?

    @ObservationIgnored private var windowState: MessageWindowState?
    @ObservationIgnored private var detailLoadFailed = false
    @ObservationIgnored private var inputRevision = 0
    @ObservationIgnored private var pipelineTask: Task<Void, Never>?
    @ObservationIgnored private var statesTask: Task<Void, Never>?
    @ObservationIgnored private var olderTask: Task<Void, Never>?
    @ObservationIgnored private var jumpTask: Task<Void, Never>?
    @ObservationIgnored private var historyRetryTask: Task<Void, Never>?
    @ObservationIgnored private var historyCancellation: Task<Void, Never>?
    @ObservationIgnored private var windowModeTask: Task<Void, Never>?
    @ObservationIgnored private var historyGate: ChatHistoryRequestGate?
    @ObservationIgnored private var viewportNeedsOlder = false
    @ObservationIgnored private var lastHistoryLayout: (version: Int, progress: Bool)?
    @ObservationIgnored private var lastEpoch: Int?
    @ObservationIgnored private var historyPumpScheduled = false
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private var wantsTailFollowing = false
    @ObservationIgnored private var registeredTailFollowing = false
    @ObservationIgnored private var everStarted = false

    init(session: HubSession, sessionId: String) {
        self.hub = session
        self.sessionId = sessionId
        self.chat = session.makeChatSession(sessionId: sessionId)
        self.interactor = session.makeChatInteractor(sessionId: sessionId)
        self.dictation = DictationController(
            api: session.api,
            recorder: AVAudioRecorderDictation()
        )
        self.mediaLoader = GeneratedMediaLoader(api: session.api, sessionId: sessionId)
        self.scratchlistAttachments = ScratchlistAttachmentLoader(api: session.api, sessionId: sessionId)
        self.header = ChatHeaderUI(
            title: String(sessionId.prefix(8)),
            subtitle: nil,
            flavor: nil,
            active: false,
            thinking: false
        )
    }

    // MARK: - Lifecycle (paired with the screen's appear/disappear)

    /// Navigation/sheet handoffs keep a single session pipe alive. Deferring
    /// the final release also absorbs SwiftUI's disappear-before-appear order.
    func retainSurface(_ id: String) {
        visibleSurfaces.insert(id)
        start()
    }

    func releaseSurface(_ id: String) {
        visibleSurfaces.remove(id)
        // Keep the model alive through the deferred teardown. A replaced
        // split detail may otherwise deallocate before this task runs, leaving
        // its SSE client running and the hub's open-chat marker stale.
        Task { [self] in
            await Task.yield()
            guard visibleSurfaces.isEmpty else { return }
            self.stop()
        }
    }

    func beginContentInspection() {
        dictation.cancel()
        jumpTask?.cancel()
        jumpTask = nil
        isJumpingToLatest = false
        // Pause following/paging without claiming the reader left the bottom.
        // The latest action still depends on viewport distance or a trimmed tail.
        readingViewportChanged(followsTail: false, needsOlder: false, isAwayFromBottom: isAwayFromBottom)
    }

    @discardableResult
    func inspectToolGroup(_ id: String, owner: String) -> Bool {
        guard toolInspection.openGroup(id, owner: owner) else { return false }
        beginContentInspection()
        retainSurface("inspector:\(owner)")
        return true
    }

    func start() {
        guard !isActive else { return }
        let preservingHistory = everStarted && (!followsTail || hasTrimmedTail)
        isActive = true
        syncTailFollowing()
        if everStarted {
            // Coming back from a stop (e.g. a full-screen cover fired the
            // screen's disappear): fresh wiring, resumed at the saved cursor.
            chat = hub.makeChatSession(sessionId: sessionId)
        }
        everStarted = true
        interactor.onEvent = { [weak self] event in
            guard let self else { return }
            switch event {
            case .sessionSuperseded(let sessionId):
                self.supersededSessionId = sessionId
            case .notice(let message):
                // Scratchlist failures already have an inline banner with a
                // retry action. A second toast obscures the same input area.
                if message != self.interactor.scratchlistError { self.showNotice(message) }
            }
        }
        interactor.onDirectSendsChanged = { [weak self] in
            self?.scheduleRecompute()
        }
        interactor.activate()
        if featuresTask == nil {
            featuresTask = Task { [weak self] in
                guard let api = self?.hub.api else { return }
                guard let features = try? await api.features() else {
                    // Retry on the next start (e.g. opened while offline).
                    self?.featuresTask = nil
                    return
                }
                self?.inputTranslationAvailable = features.isInputTranslationAvailable
                guard let settings = try? await api.hubSettings() else {
                    self?.featuresTask = nil
                    return
                }
                self?.interactor.followUpDefault = settings.followUpDefault
                // Sessions without an explicit choice follow the hub default.
                if features.isInputTranslationAvailable {
                    self?.interactor.translateInputByDefault = settings.isTranslateInputByDefault
                }
            }
        }
        dictation.onEvent = { [weak self] event in
            guard let self else { return }
            switch event {
            case .transcribed(let text):
                self.interactor.appendDictatedText(text)
            case .transcribedAndSend(let text):
                self.interactor.appendDictatedText(text)
                if self.interactor.composerDestination == .chat,
                   !self.interactor.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    self.interactor.sendMessage()
                }
            case .noProvider:
                self.showNotice(String(localized: "No transcription provider configured on hub"))
            case .error(let message):
                self.showNotice(message)
            }
        }
        // Badge count + SSE-invalidation refetch while the chat is open
        // (the Android ChatViewModel start/stop pairing).
        hub.scratchlist.open(sessionId)
        let chat = chat
        chat.onSessionRemoved = { [weak self] in
            self?.toolInspection.invalidate()
            self?.blocks = []
            self?.isEmptyBlocks = true
            self?.transcriptMessageRows = []
            self?.lastFooterBlocks = []
            self?.cachedFooters = [:]
            self?.isInitialLoading = false
            self?.hasMore = false
        }
        chat.onStoreActivity = { [weak self] in
            self?.scheduleRecompute()
        }
        chat.onLiveTextActivity = { [weak self] in
            self?.scheduleRecompute(liveTextOnly: true)
        }
        Task { [weak self] in
            await chat.start(preservingHistory: preservingHistory)
            guard let self, self.isActive, self.chat === chat else { return }
            guard let controller = chat.windowController else { return }
            self.statesTask = Task { [weak self] in
                let states = await controller.states()
                for await state in states {
                    guard let self, !Task.isCancelled else { return }
                    self.windowState = state
                    self.scheduleRecompute()
                }
            }
            await self.loadDetail()
            self.refreshGitDiffStats()
            self.refreshSkills()
            self.refreshExternalRefs()
        }
    }

    func stop() {
        guard isActive else { return }
        isActive = false
        syncTailFollowing()
        displayedReadRevision = nil
        statesTask?.cancel()
        statesTask = nil
        pipelineTask?.cancel()
        pipelineTask = nil
        gitDiffTask?.cancel()
        gitDiffTask = nil
        skillsTask?.cancel()
        skillsTask = nil
        externalRefsTask?.cancel()
        externalRefsTask = nil
        cancelHistory()
        jumpTask?.cancel()
        jumpTask = nil
        isJumpingToLatest = false
        noticeTask?.cancel()
        noticeTask = nil
        // Discard an in-flight take — the mic must not stay hot off-screen
        // (an upload already in Transcribing runs to completion and still
        // appends). Attachment chips deliberately survive this stop: a
        // full-screen cover (camera, image viewer) bounces through
        // stop/start, and un-sent uploads are cleaned up when the tray
        // deallocates with this model.
        dictation.cancel()
        interactor.deactivate()
        hub.scratchlist.release(sessionId)
        chat.stop()
    }

    func refreshGitDiffStats() {
        guard sessionIsActive != false else { return }
        gitDiffTask?.cancel()
        let api = hub.api
        let id = sessionId
        gitDiffTask = Task { [weak self] in
            async let unstagedResult = try? api.gitDiffNumstat(sessionId: id, staged: false)
            async let stagedResult = try? api.gitDiffNumstat(sessionId: id, staged: true)
            let (unstagedResponse, stagedResponse) = await (unstagedResult, stagedResult)
            guard !Task.isCancelled, let self else { return }
            let unstagedOk = unstagedResponse?.success == true
            let stagedOk = stagedResponse?.success == true
            guard unstagedOk || stagedOk else { return }
            let unstaged = NumstatParser.parse(unstagedOk ? (unstagedResponse?.stdout ?? "") : "")
            let staged = NumstatParser.parse(stagedOk ? (stagedResponse?.stdout ?? "") : "")
            let combined = SessionGitDiffStats.combine(unstaged: unstaged, staged: staged)
            self.gitDiffStats = combined.hasChanges ? combined : nil
        }
    }

    private func refreshSkills() {
        skillsTask?.cancel()
        let api = hub.api
        let id = sessionId
        skillsTask = Task { [weak self] in
            guard let response = try? await api.skills(sessionId: id),
                  !Task.isCancelled,
                  let self,
                  response.success else { return }
            let loaded = (response.skills ?? []).sorted {
                $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }
            if self.skills != loaded {
                self.skills = loaded
            }
        }
    }

    func refreshExternalRefs() {
        externalRefsTask?.cancel()
        let api = hub.api
        let id = sessionId
        externalRefsTask = Task { [weak self] in
            guard let refs = try? await api.sessionExternalRefs(sessionId: id),
                  !Task.isCancelled,
                  let self else { return }
            let next = PrChipDisplay.primary(from: refs)
            if self.primaryPr != next {
                self.primaryPr = next
            }
        }
    }

    private func showNotice(_ message: String) {
        notice = message
        noticeTask?.cancel()
        noticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            self?.notice = nil
        }
    }

    // MARK: - Actions

    func resetDisplayedReadReceipt() { displayedReadRevision = nil }

    /// The conditions under which `markDisplayed` acknowledges new tail output.
    var followsReadableTail: Bool {
        followsTail && !isInspectingContent && !isSyncingTail && !isInitialLoading
            && !loadFailed && warning == nil && !hasTrimmedTail
    }

    /// Hides this session's list dot while output it will acknowledge renders.
    func setTailFollowing(_ value: Bool) {
        wantsTailFollowing = value
        syncTailFollowing()
    }

    private func syncTailFollowing() {
        let value = wantsTailFollowing && isActive
        guard value != registeredTailFollowing else { return }
        registeredTailFollowing = value
        hub.lastSeenStore.setFollowingTail(sessionId, value)
    }

    /// Called by the laid-out transcript, with the revision belonging to its rows.
    func markDisplayed(revision: Int?, serverState: SessionReadState?) {
        guard isActive, followsReadableTail, let revision, revision != displayedReadRevision else { return }
        displayedReadRevision = revision
        Task {
            await hub.lastSeenStore.markSeen(sessionId: sessionId, revision: revision, serverState: serverState)
            if let error = hub.lastSeenStore.persistenceError {
                displayedReadRevision = nil
                showNotice(error)
            }
        }
    }

    func readingViewportChanged(followsTail: Bool, needsOlder: Bool, isAwayFromBottom: Bool) {
        let followsTail = isInspectingContent ? false : followsTail
        let needsOlder = isInspectingContent ? false : needsOlder
        let changedMode = self.followsTail != followsTail
        if changedMode {
            self.followsTail = followsTail
        }
        if !followsTail { displayedReadRevision = nil }
        let nextAway = !followsTail && isAwayFromBottom
        if self.isAwayFromBottom != nextAway {
            self.isAwayFromBottom = nextAway
        }
        viewportNeedsOlder = needsOlder
        if changedMode, !isJumpingToLatest, let controller = chat.windowController {
            if followsTail && hasTrimmedTail { jumpToLatest(); return }
            let previous = windowModeTask
            windowModeTask = Task {
                await previous?.value
                await controller.setViewMode(followsTail ? .tail : .history)
            }
        }
        if !needsOlder, olderTask != nil || historyPaging.phase == .retrying {
            cancelHistory()
        }
        scheduleHistoryPump()
    }

    func historyLaidOut(version: Int, madeProgress: Bool) {
        if lastHistoryLayout?.version == version {
            let progress = (lastHistoryLayout?.progress ?? false) || madeProgress
            lastHistoryLayout = (version, progress)
        } else {
            lastHistoryLayout = (version, madeProgress)
        }
        acknowledgeHistoryLayout()
    }

    private func acknowledgeHistoryLayout() {
        guard let layout = lastHistoryLayout else { return }
        if historyPaging.laidOut(historyVersion: layout.version, madeProgress: layout.progress) {
            scheduleHistoryPump()
        }
    }

    func retryHistory() {
        historyPaging.resume()
        viewportNeedsOlder = true
        scheduleHistoryPump()
    }

    private func scheduleHistoryPump() {
        guard !historyPumpScheduled else { return }
        historyPumpScheduled = true
        Task { [weak self] in
            // Layout's viewport report must arrive before we re-evaluate
            // demand; an inserted page may have filled the entire buffer.
            await Task.yield()
            guard let self else { return }
            self.historyPumpScheduled = false
            self.pumpHistory()
        }
    }

    private func pumpHistory() {
        guard isActive, !isInspectingContent, !isJumpingToLatest, viewportNeedsOlder, hasMore,
              !isSyncingTail, !isLoadingOlder, olderTask == nil,
              let controller = chat.windowController,
              let request = historyPaging.begin() else { return }
        let gate = ChatHistoryRequestGate()
        historyGate = gate
        let cancellation = historyCancellation
        let modeChange = windowModeTask
        olderTask = Task { [weak self] in
            await cancellation?.value
            await modeChange?.value
            guard !Task.isCancelled, gate.allowsApply else { return }
            let outcome = await controller.fetchOlder(onBeforeApply: { _ in gate.allowsApply })
            guard let self, self.historyPaging.generation == request else { return }
            self.olderTask = nil
            self.historyGate = nil
            let delay = self.historyPaging.received(outcome, generation: request)
            self.acknowledgeHistoryLayout()
            // A completed tail sync may already have tried to pump while
            // olderTask was occupied. Stale pages never acknowledge layout.
            switch outcome {
            case .stopped(.invalidated), .stopped(.epochReset): self.scheduleHistoryPump()
            default: break
            }
            if let delay {
                self.historyRetryTask = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(delay))
                    guard !Task.isCancelled, let self else { return }
                    if self.historyPaging.retryElapsed(generation: request) { self.scheduleHistoryPump() }
                }
            }
        }
    }

    private func cancelHistory() {
        historyGate?.invalidate()
        historyGate = nil
        olderTask?.cancel()
        olderTask = nil
        historyRetryTask?.cancel()
        historyRetryTask = nil
        historyPaging.cancel()
        lastHistoryLayout = nil
        if let controller = chat.windowController {
            let previous = historyCancellation
            historyCancellation = Task {
                await previous?.value
                await controller.cancelOlderLoad()
            }
        }
    }

    func jumpToLatest() {
        guard isActive, !isJumpingToLatest, let controller = chat.windowController else { return }
        cancelHistory()
        viewportNeedsOlder = false
        isJumpingToLatest = true
        let chat = chat
        let cancellation = historyCancellation
        let modeChange = windowModeTask
        jumpTask = Task { [weak self] in
            await cancellation?.value
            await modeChange?.value
            guard !Task.isCancelled else { return }
            if await controller.state.requiresLatestReset {
                await controller.syncTail(ensureAfterCurrent: true, allowingHistoryReset: true)
            }
            guard !Task.isCancelled, let self, self.isActive, self.chat === chat else { return }
            self.isJumpingToLatest = false
            self.jumpTask = nil
            // A failed catch-up must not claim that the retained window is
            // the live tail, or trim away the reader's remaining history.
            guard await !controller.state.requiresLatestReset else { return }
            await controller.setViewMode(.tail)
            guard !Task.isCancelled, self.chat === chat else { return }
            self.followsTail = true
            self.isAwayFromBottom = false
            self.jumpToLatestToken += 1
        }
    }

    /// Error state → try again (detail + a tail sync past any in-flight run).
    func retry() {
        let controller = chat.windowController
        Task { [weak self] in
            await self?.loadDetail()
            if let controller {
                await controller.syncTail(ensureAfterCurrent: true)
            }
        }
    }

    private func loadDetail() async {
        do {
            _ = try await hub.sessionStore.loadSessionDetail(sessionId)
            detailLoadFailed = false
        } catch is CancellationError {
            return
        } catch {
            detailLoadFailed = true
        }
        scheduleRecompute()
    }

    // MARK: - Pipeline scheduling

    private struct Reduction {
        let output: ChatPipelineOutput
        let streamingIds: Set<String>
        let streamingEntries: [MarkdownRenderCache.StreamingEntry]
    }

    private func scheduleRecompute(liveTextOnly: Bool = false) {
        inputRevision += 1
        if !liveTextOnly { needsReduction = true }
        guard pipelineTask == nil else { return }
        pipelineTask = Task { [weak self] in
            await self?.pipelineLoop()
        }
    }

    /// Serial drain loop; see the type comment for the ordering argument.
    /// All state reads/writes happen on the main actor — only the reduction
    /// itself hops onto the pipeline actor.
    private func pipelineLoop() async {
        while !Task.isCancelled {
            let revision = inputRevision
            var pauses = 0
            if let window = windowState {
                let detail = hub.sessionStore.detail(for: sessionId)
                let summary = hub.sessionStore.sessions.first { $0.id == sessionId }
                let machines = hub.machineStore.machines
                let live = chat.liveText
                let current: Reduction
                var settledSources: Set<String>?
                if let reduction, !needsReduction {
                    current = reduction
                } else {
                    needsReduction = false
                    let output = await pipeline.runWithUsage(
                        messages: window.messages,
                        agentState: detail?.agentState,
                        hasMoreMessages: window.hasMore,
                        directSendLocalIds: interactor.directSendLocalIds
                    )
                    guard !Task.isCancelled else { return }
                    let isThinking = detail?.thinking ?? summary?.thinking ?? false
                    current = Self.makeReduction(output, isThinking: isThinking)
                    reduction = current
                    settledSources = Self.settledMarkdown(output.blocks, except: current.streamingIds)
                }
                let visible = current.output.blocks
                let replaced = live.replacements(in: window.messages)
                // A trimmed window ends before the newest messages, so live
                // text would follow the wrong row.
                let streams = window.requiresLatestReset ? [] : live.streams.filter {
                    replaced[$0.id] == nil && !$0.text.isEmpty
                }
                await markdownCache.prepare(
                    settled: Array(settledSources?.subtracting(previousMarkdownSources) ?? []),
                    streaming: current.streamingEntries + streams.map {
                        MarkdownRenderCache.StreamingEntry(id: $0.id, text: $0.text)
                    }
                )
                if let settledSources { previousMarkdownSources = settledSources }
                let footers: [String: MessageFooter]
                if visible != lastFooterBlocks {
                    footers = await Task.detached(priority: .userInitiated) {
                        buildMessageFooters(visible)
                    }.value
                } else {
                    footers = cachedFooters
                }
                guard !Task.isCancelled else { return }
                apply(
                    visible,
                    live: streams,
                    replacedLiveText: replaced,
                    footers: footers,
                    latestUsage: current.output.latestUsage,
                    window: window,
                    detail: detail,
                    summary: summary,
                    machines: machines,
                    streamingIds: current.streamingIds
                )
                pauses = Self.pauses(for: live)
            }
            // No suspension between this check and parking, so a concurrent
            // scheduleRecompute either lands before it (loop again) or finds
            // pipelineTask nil and starts a fresh loop — never lost.
            if pauses == 0, inputRevision == revision {
                pipelineTask = nil
                return
            }
            // Only live text waits longer; a stored message ends the wait.
            repeat {
                try? await Task.sleep(for: .milliseconds(100))
                guard !Task.isCancelled else { return }
                pauses -= 1
            } while pauses > 0 && !needsReduction
            if inputRevision == revision {
                pipelineTask = nil
                return
            }
        }
    }

    /// Agent text and reasoning at the tail count as streaming while a turn runs.
    private static func makeReduction(_ output: ChatPipelineOutput, isThinking: Bool) -> Reduction {
        var ids = Set<String>()
        var entries: [MarkdownRenderCache.StreamingEntry] = []
        if isThinking {
            for block in output.blocks.reversed() {
                let text: String
                switch block {
                case .block(.agentText(let value)): text = value.text
                case .block(.agentReasoning(let value)): text = value.text
                default: return Reduction(output: output, streamingIds: ids, streamingEntries: entries)
                }
                ids.insert(block.stableId)
                entries.append(.init(id: block.stableId, text: text))
            }
        }
        return Reduction(output: output, streamingIds: ids, streamingEntries: entries)
    }

    private static func settledMarkdown(_ blocks: [VisibleChatBlock], except streamingIds: Set<String>) -> Set<String> {
        Set(blocks.flatMap { block -> [String] in
            guard !streamingIds.contains(block.stableId),
                  case .block(let value) = block else { return [] }
            switch value {
            case .userText(let text): return text.sessionReceipt?.replies.map(\.text) ?? []
            case .agentText(let text): return [text.text]
            case .agentReasoning(let text): return [text.text]
            case .toolCall(let block): return planProposalMarkdown(block.tool).map { [$0] } ?? []
            default: return []
            }
        })
    }

    /// Pauses of 100 ms after an update. Long live text is laid out again as a
    /// whole, so it updates less often.
    private static func pauses(for live: LiveText) -> Int {
        live.isEmpty ? 0 : min(4, 1 + live.streams.reduce(0) { $0 + $1.length } / 10_000)
    }

    private func apply(
        _ visible: [VisibleChatBlock],
        live: [LiveTextStream],
        replacedLiveText: [String: String],
        footers: [String: MessageFooter],
        latestUsage: LatestUsage?,
        window: MessageWindowState,
        detail: Session?,
        summary: SessionSummary?,
        machines: [Machine],
        streamingIds: Set<String>
    ) {
        guard !chat.isRemoved else { return }
        let wasThinking = header.thinking
        let streamingChanged = streamingBlockIds != streamingIds
        if streamingChanged {
            streamingBlockIds = streamingIds
        }
        if let previousEpoch = lastEpoch, let epoch = window.epoch, previousEpoch != epoch {
            cancelHistory()
            jumpToLatestToken += 1
            toolInspection.invalidate()
            toolInspection.update(visible)
        }
        if let epoch = window.epoch { lastEpoch = epoch }
        // Session/machine status events can arrive without new messages.
        // Do not invalidate the entire lazy transcript for identical output.
        let blocksChanged = blocks != visible
        if blocksChanged {
            blocks = visible
            adoptLiveRows(replacedLiveText, in: visible)
            lastFooterBlocks = visible
            cachedFooters = footers
            toolInspection.update(visible)
            var liveIDs = Set(live.map(\.id))
            func collect(_ block: ChatBlock) {
                liveIDs.insert(block.id)
                if case .toolCall(let tool) = block {
                    if let request = tool.tool.permission?.id { liveIDs.insert(request) }
                    tool.children.forEach(collect)
                }
            }
            for block in visible {
                switch block {
                case .block(let value): collect(value)
                case .toolGroup(let group):
                    liveIDs.insert(group.id)
                    group.tools.forEach { collect(.toolCall($0)) }
                }
            }
            presentationState.prune(to: liveIDs)
            liveRowIDs = liveRowIDs.filter { liveIDs.contains($0.key) }
        }
        let liveChanged = liveStreams != live
        liveStreams = live
        if blocksChanged || streamingChanged || liveChanged {
            var nextRows: [TranscriptRow] = []
            nextRows.reserveCapacity(visible.count + live.count)
            for block in visible {
                let row: TranscriptRow = if case .toolGroup(let group) = block {
                    .group(ToolGroupPresentation(group))
                } else {
                    .message(block, isStreaming: streamingIds.contains(block.stableId))
                }
                let withFooter = footers[block.stableId].map { TranscriptRow.withActions(row, $0) } ?? row
                nextRows.append(liveRowIDs[block.stableId].map {
                    TranscriptRow.replacingLiveText(withFooter, liveID: $0)
                } ?? withFooter)
            }
            nextRows += live.map { TranscriptRow.message(.block($0.block), isStreaming: true) }
            if transcriptMessageRows != nextRows {
                transcriptMessageRows = nextRows
            }
        }
        let nextHeader = Self.buildHeader(
            sessionId: sessionId,
            detail: detail,
            summary: summary,
            machines: machines
        )
        if header != nextHeader {
            header = nextHeader
        }
        if header.thinking {
            let serverStart = detail?.activeTurnStartedAt
                ?? (detail?.thinkingAt ?? 0 > 0 ? detail?.thinkingAt : nil)
            let nextStart: Int?
            if let serverStart, serverStart > 0 {
                fallbackThinkingStartedAtMs = serverStart
                nextStart = serverStart
            } else {
                if fallbackThinkingStartedAtMs == nil {
                    fallbackThinkingStartedAtMs = Int(Date().timeIntervalSince1970 * 1000)
                }
                nextStart = fallbackThinkingStartedAtMs
            }
            if activeTurnStartedAtMs != nextStart {
                activeTurnStartedAtMs = nextStart
            }
        } else {
            fallbackThinkingStartedAtMs = nil
            if activeTurnStartedAtMs != nil {
                activeTurnStartedAtMs = nil
            }
            if wasThinking {
                refreshGitDiffStats()
                refreshExternalRefs()
            }
        }
        let nextMetrics = ContextWindowMetrics.resolve(
            usage: latestUsage,
            sessionModel: detail?.model ?? summary?.model,
            flavor: header.flavor
        )
        if contextMetrics != nextMetrics {
            contextMetrics = nextMetrics
        }
        let nextTodos = detail?.todos ?? []
        if todos != nextTodos {
            todos = nextTodos
        }
        let nextBasePath = detail?.metadata?.path ?? summary?.metadata?.path
        if basePath != nextBasePath { basePath = nextBasePath }
        if hasMore != window.hasMore { hasMore = window.hasMore }
        historyPaging.refreshAvailability(hasMore: hasMore)
        if isLoadingOlder != window.isLoadingMore { isLoadingOlder = window.isLoadingMore }
        if isSyncingTail != window.isSyncingTail { isSyncingTail = window.isSyncingTail }
        if warning != window.warning { warning = window.warning }
        if tailRevision != window.tailRevision { tailRevision = window.tailRevision }
        if historyVersion != window.historyVersion { historyVersion = window.historyVersion }
        if hasTrimmedTail != window.requiresLatestReset { hasTrimmedTail = window.requiresLatestReset }
        scheduleHistoryPump()

        let isEmpty = visible.isEmpty && live.isEmpty
        if isEmptyBlocks != isEmpty { isEmptyBlocks = isEmpty }
        // syncGeneration 0 = no tail sync has even begun (the moment between
        // open and syncTail) — still "loading", never a flash of empty state.
        let syncSettled = !window.isSyncingTail && window.syncGeneration > 0
        let nextInitialLoading = isEmpty && !syncSettled && window.warning == nil
        if isInitialLoading != nextInitialLoading { isInitialLoading = nextInitialLoading }
        let nextLoadFailed = isEmpty && syncSettled && (window.warning != nil || detailLoadFailed)
        if loadFailed != nextLoadFailed { loadFailed = nextLoadFailed }

        if readThroughRevision != window.readThroughRevision { readThroughRevision = window.readThroughRevision }
        let nextReadState = SessionReadState.merge(detail?.readState, summary?.readState)
        if renderedReadState != nextReadState { renderedReadState = nextReadState }
    }

    /// Claude's message ids differ from its stream ids. The message takes over
    /// the live row, with its reading position and its open reasoning panel.
    private func adoptLiveRows(_ replaced: [String: String], in visible: [VisibleChatBlock]) {
        for stream in liveStreams {
            guard let messageId = replaced[stream.id] else { continue }
            let kind = stream.block.kind
            let block = visible.first {
                $0.contentKind == kind && $0.stableId.hasPrefix("\(messageId):") && liveRowIDs[$0.stableId] == nil
            }
            guard let block else { continue }
            liveRowIDs[block.stableId] = stream.id
            presentationState.copy(from: stream.id, to: block.stableId)
        }
    }

    // MARK: - Header derivation (Android `buildHeader` port)

    private static func buildHeader(
        sessionId: String,
        detail: Session?,
        summary: SessionSummary?,
        machines: [Machine]
    ) -> ChatHeaderUI {
        // Detail first — the fresher source once loaded (this pipe patches
        // it live); a detail without usable metadata falls through to the
        // list summary, then to the id prefix (`getSessionTitle` cascade).
        let title = detail.flatMap(detailTitle)
            ?? summary.map(SessionListModel.sessionTitle)
            ?? String(sessionId.prefix(8))

        let flavor = detail?.metadata?.flavor ?? summary?.metadata?.flavor
        let machineId = detail?.metadata?.machineId ?? summary?.metadata?.machineId
        let machineLabel: String? = machineId.map { id in
            guard let metadata = machines.first(where: { $0.id == id })?.metadata else {
                return String(id.prefix(8))
            }
            if let displayName = metadata.displayName,
               !displayName.trimmingCharacters(in: .whitespaces).isEmpty {
                return displayName
            }
            return metadata.host
        }
        let worktree = (detail?.metadata?.worktree ?? summary?.metadata?.worktree).map { tree in
            tree.name.trimmingCharacters(in: .whitespaces).isEmpty ? tree.branch : tree.name
        }
        let parts: [String] = [
            flavor.map { flavorLabel(forFlavor: $0) },
            machineLabel,
            worktree,
        ].compactMap { $0 }

        return ChatHeaderUI(
            title: title,
            subtitle: parts.isEmpty ? nil : parts.joined(separator: " · "),
            flavor: flavor,
            active: detail?.active ?? summary?.active ?? false,
            thinking: detail?.thinking ?? summary?.thinking ?? false
        )
    }

    /// Detail-side title cascade; nil when the metadata carries nothing usable.
    private static func detailTitle(_ detail: Session) -> String? {
        guard let metadata = detail.metadata else { return nil }
        if let name = metadata.name, !name.isEmpty {
            return name
        }
        if let text = metadata.summary?.text, !text.isEmpty {
            return text
        }
        if let tail = metadata.path.split(separator: "/").last(where: { !$0.isEmpty }) {
            return String(tail)
        }
        return nil
    }
}

/// The export as a Files document (`fileExporter`); never read back.
struct SessionExportDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }

    let file: SessionExportFile

    init(file: SessionExportFile) {
        self.file = file
    }

    init(configuration: ReadConfiguration) throws {
        throw CocoaError(.featureUnsupported)
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: file.data)
    }
}
