import HapiClient
import Observation
import XCTest
@testable import Hapi
@testable import HapiProtocol

@MainActor
final class SessionListFilterTests: XCTestCase {
    func testSidebarAppearanceFetchesOnceButExplicitRetryStillRefreshes() async {
        let sessions = HomeFilterTestSessions()
        sessions.failRefresh = true
        let model = HomeFilterTestData.model(sessions: sessions)
        await model.refreshOnFirstAppearance()
        await model.refreshOnFirstAppearance()
        XCTAssertEqual(sessions.refreshCount, 1)
        XCTAssertTrue(model.isOffline)
        sessions.failRefresh = false
        await model.refresh()
        XCTAssertEqual(sessions.refreshCount, 2)
        XCTAssertFalse(model.isOffline)
        await model.refreshOnFirstAppearance()
        XCTAssertEqual(sessions.refreshCount, 2)
    }

    func testSidebarInitialRefreshOutlivesPresentationCancellation() async {
        let sessions = HomeFilterTestSessions()
        let model = HomeFilterTestData.model(sessions: sessions)
        let presentation = Task {
            await Task.yield()
            await model.refreshOnFirstAppearance()
        }
        presentation.cancel()
        await presentation.value
        XCTAssertEqual(sessions.refreshCount, 1)
        XCTAssertFalse(sessions.refreshWasCancelled)
        XCTAssertTrue(model.hasRefreshedOnce)
    }

    func testEmptyAndSingleMachineHaveNoMachineFilter() {
        let sessions = HomeFilterTestSessions()
        let model = HomeFilterTestData.model(sessions: sessions)
        XCTAssertFalse(model.showsFilterMenu)
        XCTAssertFalse(model.filters.isActive)
        sessions.sessions = [HomeFilterTestData.summary("a", machine: "mac")]
        model.selectMachine("mac")
        XCTAssertTrue(model.showsFilterMenu, "The unread lens applies to a single machine too")
        XCTAssertFalse(model.showsMachineFilter)
        XCTAssertNil(model.activeMachineFilter)
        XCTAssertNil(model.filterSummary)
        XCTAssertEqual(model.rows.count, 1)
        XCTAssertEqual(model.rows.first?.project, "hapi")
    }

    func testNamesCountsAndStableOrderIncludeHistoricalMachines() {
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("1", machine: "mac-1111"),
            HomeFilterTestData.summary("2", machine: "mac-2222"),
            HomeFilterTestData.summary("3", machine: "debian"),
            HomeFilterTestData.summary("4", machine: "529e6566-history"),
            HomeFilterTestData.summary("5", machine: nil),
        ])
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac-1111", host: "old-host", name: " Mac "),
            HomeFilterTestData.machine("mac-2222", host: "Mac"),
            HomeFilterTestData.machine("debian", host: "debian", name: "  \n"),
            HomeFilterTestData.machine("unused", host: "No sessions"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)
        let options = model.machineFilters
        XCTAssertEqual(options.map(\.id), ["debian", "mac-1111", "mac-2222", "529e6566-history", unknownMachineFilterId])
        XCTAssertEqual(options.map(\.label), ["debian", "Mac · mac-1111", "Mac · mac-2222", "Machine · 529e6566", "Unknown machine"])
        sessions.sessions.reverse()
        sessions.sessions += (0..<1600).map { HomeFilterTestData.summary("extra-\($0)", machine: "mac-2222") }
        XCTAssertEqual(model.machineFilters.map(\.id), options.map(\.id))
        XCTAssertEqual(model.machineFilters.first { $0.id == "mac-2222" }?.sessionCount, 1601)
    }

    func testSingleSelectionIsIdempotentAndCountsStayUnfiltered() {
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: "mac"),
            HomeFilterTestData.summary("b", machine: "debian"),
            HomeFilterTestData.summary("c", machine: nil),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)
        let options = model.machineFilters
        XCTAssertTrue(model.rows.allSatisfy { $0.project == "hapi" }, "Machines remain in filters, not every row")
        model.selectMachine("mac")
        XCTAssertTrue(model.filters.isActive)
        XCTAssertEqual(model.rows.map(\.id), ["a"])
        XCTAssertEqual(model.rows.first?.project, "hapi")
        XCTAssertEqual(model.filterSummary, "Machine: Machine · mac")
        model.selectMachine("mac")
        XCTAssertEqual(model.activeMachineFilter, "mac")
        XCTAssertEqual(model.machineFilters, options)
        model.selectMachine(unknownMachineFilterId)
        XCTAssertEqual(model.rows.map(\.id), ["c"])
        model.selectMachine(nil)
        XCTAssertNil(model.filterSummary)
        XCTAssertEqual(model.rows.count, 3)
        model.selectMachine("debian")
        model.clearFilters()
        XCTAssertEqual(model.filters, SessionListFilters())
    }

    func testMachineGoingOfflineDoesNotRemoveHistoricalFilter() {
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: "mac"),
            HomeFilterTestData.summary("b", machine: "debian"),
        ])
        let machines = HomeFilterTestMachines([HomeFilterTestData.machine("mac", host: "MacBook")])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)
        model.selectMachine("mac")
        XCTAssertEqual(model.filterSummary, "Machine: MacBook")
        machines.machines = []
        model.reconcileFilters()
        XCTAssertEqual(model.activeMachineFilter, "mac")
        XCTAssertEqual(model.rows.map(\.id), ["a"])
        XCTAssertEqual(model.filterSummary, "Machine: Machine · mac")
    }

    func testVanishedSelectionDoesNotResurrectAndNewHomeStartsUnfiltered() {
        let a = HomeFilterTestData.summary("a", machine: "mac")
        let sessions = HomeFilterTestSessions([a, HomeFilterTestData.summary("b", machine: "debian")])
        let model = HomeFilterTestData.model(sessions: sessions)
        model.selectMachine("mac")
        XCTAssertFalse(HomeFilterTestData.model(sessions: sessions).filters.isActive)
        sessions.sessions.removeFirst()
        XCTAssertNil(model.activeMachineFilter)
        model.reconcileFilters()
        XCTAssertFalse(model.filters.isActive)
        sessions.sessions.append(a)
        XCTAssertNil(model.activeMachineFilter)
        model.selectMachine("not-a-session-group")
        XCTAssertFalse(model.filters.isActive)
        model.selectMachine("mac")
        sessions.sessions.removeAll { $0.id == "b" }
        model.reconcileFilters()
        XCTAssertFalse(model.filters.isActive, "One remaining group no longer needs a filter")
    }

    func testRefreshReadingAndExistingActionsStillUseTheSameStores() async throws {
        let sessions = HomeFilterTestSessions([
            HomeFilterTestData.summary("a", machine: "mac"),
            HomeFilterTestData.summary("b", machine: "debian"),
        ])
        let machines = HomeFilterTestMachines()
        let seen = LastSeenStore()
        let model = SessionListModel(sessionStore: sessions, machineStore: machines, lastSeenStore: seen, hubUrl: "test")
        await model.refresh()
        XCTAssertEqual(sessions.refreshCount, 1)
        XCTAssertEqual(machines.refreshCount, 1)
        XCTAssertTrue(model.hasLoaded)
        XCTAssertTrue(model.rows.allSatisfy { !$0.unread })
        sessions.sessions[0].updatedAt += 1
        model.selectedSessionId = "a"
        XCTAssertEqual(seen.lastSeenAt("a"), 0, "Navigation and metadata are not reading")
        model.setPinMode(sessionId: "b", mode: .global)
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(model.rows.first?.id, "b")
        XCTAssertEqual(SessionListModel.pinnedCount(of: model.rows), 1)
        model.archiveSession(sessionId: "b")
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(model.rows.map(\.id), ["a"])
        sessions.failRefresh = true
        await model.refresh()
        XCTAssertTrue(model.isOffline)
        XCTAssertEqual(model.rows.count, 1)
    }

    func testUnreadLensKeepsTheSelectedSessionAndMarkAllReadClearsIt() async throws {
        var stale = HomeFilterTestData.summary("seen", machine: "mac")
        stale.contentRevision = 10
        var fresh = HomeFilterTestData.summary("fresh", machine: "mac")
        fresh.contentRevision = 20
        let sessions = HomeFilterTestSessions([fresh, stale])
        let lastSeen = LastSeenStore()
        await lastSeen.markSeen(sessionId: "seen", revision: 10)
        let model = SessionListModel(sessionStore: sessions, machineStore: HomeFilterTestMachines(),
                                     lastSeenStore: lastSeen, hubUrl: "test")
        XCTAssertEqual(model.unreadCount, 1)

        model.setUnreadOnly(true)
        XCTAssertEqual(model.rows.map(\.id), ["fresh"])
        XCTAssertEqual(model.filterSummary, String(localized: "Unread only"))
        model.selectedSessionId = "seen"
        XCTAssertEqual(model.rows.map(\.id), ["fresh", "seen"])

        model.markAllRead()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(model.unreadCount, 0)
        XCTAssertEqual(model.rows.map(\.id), ["seen"])
        model.clearFilters()
        XCTAssertFalse(model.filters.unreadOnly)
    }

    func testStatusFilterKeepsTheSelectedSessionAndClearsWithTheOthers() {
        var stopped = HomeFilterTestData.summary("stopped", machine: "mac")
        stopped.active = false
        let sessions = HomeFilterTestSessions([HomeFilterTestData.summary("live", machine: "mac"), stopped])
        let model = HomeFilterTestData.model(sessions: sessions)

        model.setStatus(.active)
        XCTAssertEqual(model.rows.map(\.id), ["live"])
        XCTAssertTrue(model.hasActiveFilters)
        XCTAssertEqual(model.filterSummary, "Active only")
        model.setStatus(.archived)
        XCTAssertEqual(model.rows.map(\.id), ["stopped"])
        model.setUnreadOnly(true)
        XCTAssertEqual(model.filterSummary, "Archived only · Unread only")
        model.setUnreadOnly(false)
        model.selectedSessionId = "live"
        XCTAssertEqual(model.rows.map(\.id), ["live", "stopped"], "The open session never disappears")

        // An idle session with a running job is still live work (web #1404).
        model.selectedSessionId = nil
        sessions.sessions[1].attachedJob = AttachedJob(key: "k", label: "Import", heartbeatAt: 0, startedAt: 0, updatedAt: 0)
        XCTAssertEqual(model.rows.map(\.id), [])
        model.setStatus(.active)
        XCTAssertEqual(model.rows.map(\.id), ["live", "stopped"])
        sessions.sessions[1].attachedJob?.status = .failed
        XCTAssertEqual(model.rows.map(\.id), ["live"])

        sessions.sessions = []
        XCTAssertTrue(model.showsFilterMenu, "An applied filter stays reachable over an empty list")
        model.clearFilters()
        XCTAssertEqual(model.filters.status, .all)
        XCTAssertFalse(model.showsFilterMenu)
    }

    func testActiveFirstIsTheDefaultOrderAndPinsStillLead() {
        var oldLive = HomeFilterTestData.summary("old-live", machine: "mac")
        oldLive.createdAt = 3
        oldLive.lastUserMessageAt = 100
        var newStopped = HomeFilterTestData.summary("new-stopped", machine: "mac")
        newStopped.active = false
        newStopped.createdAt = 1
        newStopped.lastUserMessageAt = 200
        var pinnedStopped = HomeFilterTestData.summary("pinned-stopped", machine: "mac")
        pinnedStopped.active = false
        pinnedStopped.pinned = true
        let sessions = HomeFilterTestSessions(sortSessionSummaries([oldLive, newStopped, pinnedStopped]))
        let prefs = SessionListOrderPrefs(defaults: nil)
        let model = SessionListModel(sessionStore: sessions, machineStore: HomeFilterTestMachines(),
                                     lastSeenStore: LastSeenStore(), orderPrefs: prefs, hubUrl: "test")

        XCTAssertEqual(model.rows.map(\.id), ["pinned-stopped", "old-live", "new-stopped"])
        XCTAssertFalse(model.isCustomized)
        model.setActiveFirst(false)
        XCTAssertEqual(model.rows.map(\.id), ["pinned-stopped", "new-stopped", "old-live"])
        model.setSort(.created)
        XCTAssertEqual(model.rows.map(\.id), ["pinned-stopped", "old-live", "new-stopped"])
        XCTAssertEqual(SessionListModel.pinnedCount(of: model.rows), 1)
        XCTAssertTrue(model.isCustomized)
        XCTAssertFalse(model.hasActiveFilters, "Ordering is a preference, not a filter")
        XCTAssertNil(model.filterSummary)
        model.clearFilters()
        XCTAssertEqual(prefs.order, SessionListOrder(sort: .created, activeFirst: false))
        XCTAssertEqual(HomeFilterTestData.model(sessions: sessions).order, .default,
                       "Tests and previews never share the stored choice")

        // Search keeps relevance with the base order as tie-break, as on web.
        model.setActiveFirst(true)
        model.searchQuery = "review"
        XCTAssertEqual(model.rows.map(\.id), ["pinned-stopped", "new-stopped", "old-live"])
    }

    func testSearchRanksTitlesWithinPinSections() {
        var pinned = HomeFilterTestData.summary("pinned", machine: "mac")
        pinned.pinned = true
        pinned.metadata?.name = "deploy notes"
        var exact = HomeFilterTestData.summary("exact", machine: "mac")
        exact.metadata?.name = "deploy"
        var other = HomeFilterTestData.summary("other", machine: "mac")
        other.metadata?.name = "refactor"
        let sessions = HomeFilterTestSessions(sortSessionSummaries([other, exact, pinned]))
        let model = HomeFilterTestData.model(sessions: sessions)

        model.searchQuery = "deploy"
        XCTAssertTrue(model.isSearching)
        XCTAssertEqual(model.rows.map(\.id), ["pinned", "exact"])
        XCTAssertEqual(SessionListModel.pinnedCount(of: model.rows), 1)
        model.searchQuery = "   "
        XCTAssertEqual(model.rows.count, 3)
    }

    func testConnectionNoticeHasOneMessageAndHealthyStateIsEmpty() {
        XCTAssertNil(SessionConnectionNotice(state: .connected, showsCachedSessions: false).message)
        XCTAssertEqual(SessionConnectionNotice(state: .backoff(attempt: 2), showsCachedSessions: false).message, "Reconnecting…")
        XCTAssertEqual(SessionConnectionNotice(state: .backoff(attempt: 2), showsCachedSessions: true).message, "Offline — showing cached sessions")
        XCTAssertEqual(SessionConnectionNotice(state: .connected, showsCachedSessions: true).message, "Offline — showing cached sessions")
        let states: [SSEConnectionState] = [.idle, .connecting, .suspended]
        for state in states {
            XCTAssertNotNil(SessionConnectionNotice(state: state, showsCachedSessions: false).message)
        }
    }

    func testProjectGroupsAreDefaultMachineAwareDisambiguatedAndCollapsible() {
        let s1 = SessionSummary(
            id: "s1", active: true, thinking: false, activeAt: 3000, updatedAt: 3000,
            metadata: SessionSummaryMetadata(name: "Work HAPI", path: "/Users/dev/work/hapi", machineId: "mac-1", flavor: "codex"),
            metadataVersion: 1, agentStateVersion: 1, todosUpdatedAt: 0, pendingRequestsCount: 0
        )
        let s2 = SessionSummary(
            id: "s2", active: true, thinking: false, activeAt: 2000, updatedAt: 2000,
            metadata: SessionSummaryMetadata(name: "OSS HAPI", path: "/Users/dev/oss/hapi", machineId: "mac-1", flavor: "claude"),
            metadataVersion: 1, agentStateVersion: 1, todosUpdatedAt: 0, pendingRequestsCount: 0
        )
        let s3 = SessionSummary(
            id: "s3", active: true, thinking: false, activeAt: 1000, updatedAt: 1000,
            metadata: SessionSummaryMetadata(name: "Linux HAPI", path: "/Users/dev/work/hapi", machineId: "linux-1", flavor: "codex"),
            metadataVersion: 1, agentStateVersion: 1, todosUpdatedAt: 0, pendingRequestsCount: 0
        )
        let sessions = HomeFilterTestSessions([s1, s2, s3])
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac-1", host: "mac.local", name: "Mac Studio"),
            HomeFilterTestData.machine("linux-1", host: "devbox", name: "DevBox"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)

        let initial = model.listSnapshot
        XCTAssertEqual(initial.projectSections.count, 3)
        XCTAssertEqual(initial.projectSections.map(\.title), ["work/hapi", "oss/hapi", "hapi"])
        XCTAssertEqual(initial.projectSections.map(\.machineLabel), ["Mac Studio", "Mac Studio", "DevBox"])
        XCTAssertTrue(initial.projectSections.allSatisfy { !$0.isCollapsed })
        XCTAssertEqual(initial.displayedSessionIds, ["s1", "s2", "s3"])

        let firstSectionId = initial.projectSections[0].id
        model.toggleProjectSection(firstSectionId)
        let collapsed = model.listSnapshot
        XCTAssertTrue(collapsed.projectSections[0].isCollapsed)
        XCTAssertEqual(collapsed.displayedSessionIds, ["s2", "s3"])

        // Selecting a session inside a collapsed section auto-expands it.
        model.selectedSessionId = "s1"
        XCTAssertFalse(model.listSnapshot.projectSections[0].isCollapsed)
        XCTAssertEqual(model.listSnapshot.displayedSessionIds, ["s1", "s2", "s3"])
    }

    func testMemoizedSnapshotInvalidatesOnRealStoreRevisionsAndInteractions() async throws {
        actor StaticPerformer: HTTPPerforming {
            var responses: [String: Data] = [:]
            func setResponse(_ pathPrefix: String, data: Data) {
                responses[pathPrefix] = data
            }
            func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let path = request.url?.path ?? ""
                let body = responses.first { path.hasPrefix($0.key) }?.value ?? Data("{}".utf8)
                let response = HTTPURLResponse(
                    url: request.url ?? URL(string: "http://localhost")!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (body, response)
            }
        }

        let performer = StaticPerformer()
        let baseURL = URL(string: "http://127.0.0.1:3006")!
        let credentials = InMemoryCredentialStore()
        // Valid-format JWT with exp far in the future so AuthManager never refreshes.
        let header = Data("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".utf8).base64EncodedString()
        let payload = Data("{\"exp\":9999999999}".utf8).base64EncodedString()
        try credentials.store(HubCredentials(
            hubUrl: baseURL.absoluteString,
            accessToken: "access-token",
            jwt: "\(header).\(payload).sig"
        ))
        let auth = AuthManager(
            baseURL: baseURL,
            credentialStore: credentials,
            performer: performer,
            now: { Date(timeIntervalSince1970: 1_000) }
        )
        let api = APIClient(baseURL: baseURL, authManager: auth, performer: performer)
        let sessionStore = SessionListStore(api: api, refreshBatch: .milliseconds(1))
        let machineStore = MachineStore(api: api)
        let lastSeenStore = LastSeenStore()

        var s1 = HomeFilterTestData.summary("s1", machine: "mac-1")
        s1.contentRevision = 2
        var s2 = HomeFilterTestData.summary("s2", machine: "linux-1")
        s2.contentRevision = 1
        let sessionsJSON = try HapiJSON.encoder.encode(SessionsResponse(sessions: [s1, s2]))
        let machinesJSON = try HapiJSON.encoder.encode(MachinesResponse(machines: [
            HomeFilterTestData.machine("mac-1", host: "mac.local", name: "MacBook"),
            HomeFilterTestData.machine("linux-1", host: "devbox", name: "Linux"),
        ]))
        await performer.setResponse("/api/sessions", data: sessionsJSON)
        await performer.setResponse("/api/machines", data: machinesJSON)

        try await sessionStore.refresh()
        try await machineStore.refresh()

        let model = SessionListModel(
            sessionStore: sessionStore,
            machineStore: machineStore,
            lastSeenStore: lastSeenStore,
            hubUrl: "test"
        )

        // Repeated reads without store or interaction mutations stay identical and consistent.
        let first = model.listSnapshot
        let second = model.listSnapshot
        XCTAssertEqual(first, second)
        XCTAssertEqual(model.unreadCount, 2)
        XCTAssertEqual(model.machineFilters.map { $0.id }, ["linux-1", "mac-1"])
        XCTAssertEqual(model.machineFilters.map { $0.label }, ["Linux", "MacBook"])

        // Marking a session read bumps LastSeenStore.revision and invalidates memoized unreadCount + rows.
        await lastSeenStore.markSeen(sessionId: "s1", revision: 2)
        XCTAssertEqual(model.unreadCount, 1)
        XCTAssertEqual(model.rows.first { $0.id == "s1" }?.unread, false)
        XCTAssertEqual(model.rows.first { $0.id == "s2" }?.unread, true)

        // Explicit user actions bump interactionVersion and immediately recompute snapshot.
        let beforeInteraction = model.interactionVersion
        model.selectMachine("mac-1")
        XCTAssertGreaterThan(model.interactionVersion, beforeInteraction)
        XCTAssertEqual(model.listSnapshot.displayedSessionIds, ["s1"])

        model.clearFilters()
        XCTAssertEqual(model.listSnapshot.displayedSessionIds, ["s1", "s2"])

        // MachineStore update invalidates cached machine labels without touching sessions.
        let renamedMachinesJSON = try HapiJSON.encoder.encode(MachinesResponse(machines: [
            HomeFilterTestData.machine("mac-1", host: "mac.local", name: "Mac Studio"),
            HomeFilterTestData.machine("linux-1", host: "devbox", name: "Linux"),
        ]))
        await performer.setResponse("/api/machines", data: renamedMachinesJSON)
        try await machineStore.refresh()
        XCTAssertEqual(model.machineFilters.first { $0.id == "mac-1" }?.label, "Mac Studio")
    }
}

/// In-memory observable stores: no networking, Keychain or disk snapshots.
@MainActor @Observable
final class HomeFilterTestSessions: SessionListStoring {
    var sessions: [SessionSummary]
    var refreshCount = 0
    var refreshWasCancelled = false
    var failRefresh = false
    init(_ sessions: [SessionSummary] = []) { self.sessions = sessions }
    func refresh() async throws {
        refreshCount += 1
        refreshWasCancelled = Task.isCancelled
        if failRefresh { throw URLError(.notConnectedToInternet) }
    }
    func scheduleRefresh() {}
    func fullResync() async throws { try await refresh() }
    func applySessionEvent(_ event: SyncEvent) {}
    func setPinMode(sessionId: String, mode: SessionPinMode) async throws {
        guard let index = sessions.firstIndex(where: { $0.id == sessionId }) else { return }
        sessions[index].pinned = mode == .project
        sessions[index].globalPinned = mode == .global
        sessions = sortSessionSummaries(sessions)
    }
    var retriedCleanupIds: [String] = []
    var onArchiveSession: (@MainActor (String) async throws -> Void)?
    func archiveSession(sessionId: String) async throws {
        if let onArchiveSession {
            try await onArchiveSession(sessionId)
        }
        sessions.removeAll { $0.id == sessionId }
    }
    func retryArchiveCleanup(sessionId: String) async throws { retriedCleanupIds.append(sessionId) }
    func renameSession(sessionId: String, name: String) async throws {
        guard let index = sessions.firstIndex(where: { $0.id == sessionId }) else { return }
        sessions[index].metadata?.name = name
    }
    /// Scripted lifecycle answers for `SessionLifecycleActionTests`.
    var deleteError: (any Error)?
    var reopenError: (any Error)?
    var reopenTarget: String?
    func deleteSession(sessionId: String) async throws {
        if let deleteError { throw deleteError }
        sessions.removeAll { $0.id == sessionId }
    }
    func reopenSession(sessionId: String) async throws -> ReopenSessionResponse {
        if let reopenError { throw reopenError }
        return ReopenSessionResponse(ok: true, sessionId: reopenTarget ?? sessionId, resumed: true)
    }
}

@MainActor @Observable
final class HomeFilterTestMachines: MachineListStoring {
    var machines: [Machine]
    var refreshCount = 0
    init(_ machines: [Machine] = []) { self.machines = machines }
    func refresh() async throws { refreshCount += 1 }
    func scheduleRefresh() {}
    func applyMachineEvent(machineId: String, data: MachineUpdatedData?) {}
}

@MainActor
enum HomeFilterTestData {
    static func model(sessions: HomeFilterTestSessions, machines: HomeFilterTestMachines = HomeFilterTestMachines()) -> SessionListModel {
        SessionListModel(sessionStore: sessions, machineStore: machines, lastSeenStore: LastSeenStore(), hubUrl: "test")
    }

    static func summary(_ id: String, machine: String?) -> SessionSummary {
        SessionSummary(id: id, active: true, thinking: false, activeAt: 1000, updatedAt: 1000,
                       metadata: SessionSummaryMetadata(name: "Review \(id)", path: "/workspace/hapi", machineId: machine, flavor: "codex"),
                       metadataVersion: 1, agentStateVersion: 1, todosUpdatedAt: 0, pendingRequestsCount: 0)
    }

    static func machine(_ id: String, host: String, name: String? = nil) -> Machine {
        Machine(id: id, namespace: "test", seq: 1, createdAt: 0, updatedAt: 0, active: true, activeAt: 0,
                metadata: MachineMetadata(host: host, platform: "darwin", happyCliVersion: "test", displayName: name),
                metadataVersion: 1, runnerStateVersion: 0)
    }
}
