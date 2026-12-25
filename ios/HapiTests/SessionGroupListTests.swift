import HapiClient
import HapiProtocol
import XCTest
@testable import Hapi

@MainActor
final class SessionGroupListTests: XCTestCase {
    private func summary(
        _ id: String,
        name: String,
        path: String = "/work/proj",
        machine: String? = "mac",
        active: Bool = true,
        thinking: Bool = false,
        updatedAt: Int = 1_000,
        lastUserMessageAt: Int? = nil,
        pinned: Bool? = nil,
        globalPinned: Bool? = nil,
        groupLeaderId: String? = nil,
        lifecycleState: String? = nil,
        worktree: WorktreeMetadata? = nil,
        pendingRequestsCount: Int = 0,
        pendingRequestKinds: [PendingRequestKind] = [],
        contentRevision: Int? = nil,
        derivedToolWork: Bool? = nil
    ) -> SessionSummary {
        SessionSummary(
            contentRevision: contentRevision,
            id: id,
            active: active,
            thinking: thinking,
            activeAt: 1_000,
            updatedAt: updatedAt,
            createdAt: updatedAt,
            lastUserMessageAt: lastUserMessageAt ?? updatedAt,
            pinned: pinned,
            globalPinned: globalPinned,
            metadata: SessionSummaryMetadata(
                name: name,
                path: path,
                machineId: machine,
                flavor: "claude",
                worktree: worktree,
                groupLeaderId: groupLeaderId,
                lifecycleState: lifecycleState
            ),
            metadataVersion: 1,
            agentStateVersion: 1,
            todosUpdatedAt: 0,
            pendingRequestsCount: pendingRequestsCount,
            pendingRequestKinds: pendingRequestKinds,
            derivedToolWork: derivedToolWork
        )
    }

    private func groupFixture() -> [SessionSummary] {
        [
            summary("leader", name: "Release leader", updatedAt: 300),
            summary("member-a", name: "Fix login", updatedAt: 200, groupLeaderId: "leader"),
            summary("member-b", name: "Update docs", path: "/work/other", machine: "debian", updatedAt: 100, groupLeaderId: "leader"),
        ]
    }

    /// The member summary carried by the leader's own row.
    private func memberBar(in snapshot: SessionListSnapshot, leaderId: String) -> SessionGroupSummaryUI? {
        for item in snapshot.pinnedItems + snapshot.recentItems {
            if case .session(let row, let group, _) = item, row.id == leaderId {
                return group
            }
        }
        return nil
    }

    /// The row's precomputed dissolve flag, which the context menu reads.
    private func rowCanDissolve(in snapshot: SessionListSnapshot, sessionId: String) -> Bool? {
        for item in snapshot.pinnedItems + snapshot.recentItems {
            if case .session(let row, _, let canDissolve) = item, row.id == sessionId {
                return canDissolve
            }
        }
        return nil
    }

    private func members(in snapshot: SessionListSnapshot, leaderId: String) -> [SessionMemberRowUI] {
        (snapshot.pinnedItems + snapshot.recentItems).compactMap { item in
            if case .groupMember(let member) = item, member.leaderId == leaderId {
                return member
            }
            return nil
        }
    }

    private func waitUntil(_ condition: @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<200 where !condition() {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(condition(), file: file, line: line)
    }

    func testRowSubtitleShowsWorktreeAfterProject() {
        let sessions = HomeFilterTestSessions([
            summary("plain", name: "Plain", updatedAt: 300),
            summary("named", name: "Named", path: "/work/proj-wt/feature", updatedAt: 200,
                    worktree: WorktreeMetadata(basePath: "/work/proj", branch: "feature", name: "feature")),
            // A blank name falls back to the checkout directory, as on web.
            summary("unnamed", name: "Unnamed", path: "/tmp/wt/checkout-2", updatedAt: 100,
                    worktree: WorktreeMetadata(basePath: "/work/proj", branch: "x", name: "  ")),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)
        XCTAssertEqual(model.rows.map(\.subtitle), ["proj", "proj · feature", "proj · checkout-2"])
    }

    func testProjectHeaderImpliesProjectOnlyWhereSomethingElseFillsTheLine() throws {
        let sessions = HomeFilterTestSessions(groupFixture() + [
            summary("plain", name: "Plain", updatedAt: 250),
            summary("wt", name: "Worktree", path: "/work/proj-wt/feature", updatedAt: 240,
                    worktree: WorktreeMetadata(basePath: "/work/proj", branch: "feature", name: "feature")),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)
        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)

        var sectionRows: [String: (row: SessionRowUI, hasGroup: Bool)] = [:]
        for section in model.listSnapshot.projectSections {
            for item in section.items {
                switch item {
                case .session(let row, let group, _): sectionRows[row.id] = (row, group != nil)
                case .groupMember(let member): sectionRows[member.id] = (member.row, false)
                }
            }
        }
        func detail(_ id: String) throws -> String? {
            let entry = try XCTUnwrap(sectionRows[id])
            return entry.row.detailSubtitle(hasGroup: entry.hasGroup)
        }
        // The leader's member summary and a worktree replace the header's project.
        XCTAssertNil(try detail("leader"))
        XCTAssertEqual(try detail("wt"), "feature")
        // A plain row keeps it rather than leaving an empty line.
        XCTAssertEqual(try detail("plain"), "proj")
        // A member nested under another project's header keeps its own project.
        XCTAssertEqual(try detail("member-a"), "proj")
        XCTAssertEqual(try detail("member-b"), "other")
        XCTAssertEqual(sectionRows["member-a"]?.row.projectImplied, true)
        XCTAssertEqual(sectionRows["member-b"]?.row.projectImplied, false)
        // Rows outside project sections (pinned, search) keep the full text.
        XCTAssertEqual(model.rows.first { $0.id == "wt" }?.detailSubtitle(hasGroup: false), "proj · feature")
    }

    func testFoldsMembersByDefaultPersistsOpenStateAndShowsMemberProjects() throws {
        let suite = "session-group-list-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let sessions = HomeFilterTestSessions(groupFixture())
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac", host: "MacBook"),
            HomeFilterTestData.machine("debian", host: "debian"),
        ])
        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: machines,
            lastSeenStore: LastSeenStore(),
            openGroupStore: SessionGroupOpenStore(scope: "test", defaults: defaults),
            hubUrl: "test"
        )

        XCTAssertEqual(model.rows.map(\.id), ["leader"])
        XCTAssertEqual(model.displayedSessionIds, ["leader"])
        let foldedBar = try XCTUnwrap(memberBar(in: model.listSnapshot, leaderId: "leader"))
        XCTAssertEqual(foldedBar.memberCount, 2)
        XCTAssertTrue(foldedBar.isExpandable)
        XCTAssertFalse(foldedBar.isExpanded)
        XCTAssertTrue(members(in: model.listSnapshot, leaderId: "leader").isEmpty)

        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
        XCTAssertEqual(model.displayedSessionIds, ["leader", "member-a", "member-b"])
        let expandedMembers = members(in: model.listSnapshot, leaderId: "leader")
        XCTAssertEqual(expandedMembers.map(\.id), ["member-a", "member-b"])
        XCTAssertEqual(expandedMembers.map(\.row.project), ["proj", "other"])
        // Only the last member draws the separator that closes the group.
        XCTAssertEqual(expandedMembers.map(\.isLast), [false, true])

        // Reloading with the same scope restores the explicitly opened group.
        let reloaded = SessionListModel(
            sessionStore: sessions,
            machineStore: machines,
            lastSeenStore: LastSeenStore(),
            openGroupStore: SessionGroupOpenStore(scope: "test", defaults: defaults),
            hubUrl: "test"
        )
        XCTAssertEqual(reloaded.displayedSessionIds, ["leader", "member-a", "member-b"])
    }

    func testReportsWaitingWorkingAndUnreadCountsOnFoldedBar() throws {
        let sessions = HomeFilterTestSessions([
            summary("leader", name: "Release leader", updatedAt: 400),
            summary("waiting", name: "Approve bash", updatedAt: 300, groupLeaderId: "leader",
                    pendingRequestsCount: 1, pendingRequestKinds: [.permission], contentRevision: 2),
            summary("working", name: "Run tests", thinking: true, updatedAt: 200, groupLeaderId: "leader"),
            summary("tools", name: "Open tool", updatedAt: 150, groupLeaderId: "leader", derivedToolWork: true),
            summary("unread", name: "Finished", updatedAt: 100, groupLeaderId: "leader", contentRevision: 3),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)
        let bar = try XCTUnwrap(memberBar(in: model.listSnapshot, leaderId: "leader"))
        XCTAssertEqual(bar.memberCount, 4)
        XCTAssertEqual(bar.status, SessionGroupStatus(waiting: 1, working: 2, unread: 2))
    }

    func testSearchKeepsLeaderContainerRanksByBestMemberAndDoesNotPersistFilterFolds() throws {
        let sessions = HomeFilterTestSessions([
            summary("path-only", name: "Unrelated", path: "/work/proj/zebra", updatedAt: 900),
            summary("leader", name: "Release leader", path: "/work/proj/zebra", updatedAt: 300),
            summary("weak-member", name: "Other work", path: "/work/proj/zebra", updatedAt: 800, groupLeaderId: "leader"),
            summary("exact-member", name: "zebra", path: "/work/proj/zebra", updatedAt: 100, groupLeaderId: "leader"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)

        // Manually open then fold before searching.
        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
        model.toggleMemberList(leaderId: "leader", currentlyOpen: true)
        XCTAssertEqual(model.displayedSessionIds, ["path-only", "leader"])

        model.searchQuery = "zebra"
        XCTAssertEqual(model.displayedSessionIds, ["leader", "exact-member", "weak-member", "path-only"])
        XCTAssertTrue(try XCTUnwrap(memberBar(in: model.listSnapshot, leaderId: "leader")).isExpanded)

        // Folding during search is transient and ends with the search.
        model.toggleMemberList(leaderId: "leader", currentlyOpen: true)
        XCTAssertEqual(model.displayedSessionIds, ["leader", "path-only"])
        model.searchQuery = ""
        XCTAssertEqual(model.displayedSessionIds, ["path-only", "leader"])
        model.searchQuery = "zebra"
        XCTAssertEqual(model.displayedSessionIds, ["leader", "exact-member", "weak-member", "path-only"])
    }

    func testShowFilterLeavesMembersAsOrdinaryRowsWhenLeaderIsHidden() {
        let sessions = HomeFilterTestSessions([
            summary("leader", name: "Archived leader", active: false, updatedAt: 300, lifecycleState: "archived"),
            summary("member", name: "Active member", active: true, updatedAt: 200, groupLeaderId: "leader"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions)
        XCTAssertEqual(model.rows.map(\.id), ["leader"])

        model.setStatus(.active)
        XCTAssertEqual(model.rows.map(\.id), ["member"])
        XCTAssertEqual(model.displayedSessionIds, ["member"])
        XCTAssertNil(memberBar(in: model.listSnapshot, leaderId: "leader"))
    }

    func testPinnedMembersOrderingGlobalPinBreakoutAndUnpinReopensGroup() async throws {
        var rows = groupFixture()
        rows[2].pinned = true // member-b project-pinned
        let sessions = HomeFilterTestSessions(rows)
        let model = HomeFilterTestData.model(sessions: sessions)

        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
        let expanded = members(in: model.listSnapshot, leaderId: "leader")
        XCTAssertEqual(expanded.map(\.id), ["member-b", "member-a"])

        // Globally pinning a member moves it to the top-level Pinned section.
        model.toggleMemberList(leaderId: "leader", currentlyOpen: true) // fold leader
        model.setPinMode(sessionId: "member-a", mode: .global)
        await waitUntil { model.rows.map(\.id) == ["member-a", "leader"] }
        XCTAssertEqual(model.listSnapshot.pinnedItems.compactMap(\.sessionId), ["member-a"])

        // Unpinning a globally pinned member returns it and opens its leader's group.
        model.setPinMode(sessionId: "member-a", mode: .none)
        await waitUntil { model.displayedSessionIds == ["leader", "member-b", "member-a"] }
    }

    func testPinnedLeaderKeepsMembersInsidePinnedSection() {
        var rows = groupFixture()
        rows[0].pinned = true
        let sessions = HomeFilterTestSessions(rows)
        let model = HomeFilterTestData.model(sessions: sessions)
        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)

        XCTAssertEqual(model.listSnapshot.pinnedItems.compactMap(\.sessionId), ["leader", "member-a", "member-b"])
        XCTAssertTrue(model.listSnapshot.recentItems.isEmpty)
    }

    func testSelectingAMemberOpensItsGroupEvenAfterManualFold() {
        let sessions = HomeFilterTestSessions(groupFixture())
        let model = HomeFilterTestData.model(sessions: sessions)
        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
        model.toggleMemberList(leaderId: "leader", currentlyOpen: true)
        XCTAssertEqual(model.displayedSessionIds, ["leader"])

        model.selectedSessionId = "member-a"
        XCTAssertEqual(model.displayedSessionIds, ["leader", "member-a", "member-b"])
    }

    func testDissolvePromptActionFailureAndGlobalPinnedAvailability() async throws {
        var rows = groupFixture()
        rows[1].thinking = true
        rows[2].metadata?.worktree = WorktreeMetadata(basePath: "/work/other", branch: "docs", name: "docs")
        rows[1].globalPinned = true
        rows[2].globalPinned = true
        let sessions = HomeFilterTestSessions(rows)

        var archived: [String] = []
        var failMember = true
        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let ops = SessionGroupDissolveOperations(
            archiveSession: { @MainActor id, _, _ in
                archived.append(id)
                if id == "member-a" && failMember {
                    throw APIError(status: 500, code: "runner busy")
                }
                if let index = sessions.sessions.firstIndex(where: { $0.id == id }) {
                    sessions.sessions[index].active = false
                    sessions.sessions[index].metadata?.lifecycleState = SessionLifecycle.archived
                }
            },
            fetchSessions: { @MainActor in sessions.sessions },
            refreshSessions: {}
        )
        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            dissolveOps: ops,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        // Even with every member globally pinned (non-expandable bar), dissolve stays reachable.
        let bar = try XCTUnwrap(memberBar(in: model.listSnapshot, leaderId: "leader"))
        XCTAssertFalse(bar.isExpandable)
        XCTAssertEqual(rowCanDissolve(in: model.listSnapshot, sessionId: "leader"), true)

        let prompt = try XCTUnwrap(model.dissolvePrompt(forLeaderId: "leader"))
        XCTAssertEqual(prompt.count, 3)
        XCTAssertEqual(prompt.impact.working, 1)
        XCTAssertEqual(prompt.impact.worktree, 1)
        XCTAssertTrue(prompt.description.contains("Release leader"))

        // First attempt fails on member-a and leaves leader running.
        model.dissolveGroup(leaderId: "leader")
        await waitUntil { !model.dissolvingLeaderIds.contains("leader") && model.actionError != nil }
        XCTAssertEqual(model.actionErrorTitle, String(localized: "Archive could not be confirmed"))
        XCTAssertFalse(archived.contains("leader"))

        // Mark member-a archived on the server; unconfirmed retry still dissolves member-a then leader.
        if let index = sessions.sessions.firstIndex(where: { $0.id == "member-a" }) {
            sessions.sessions[index].active = false
            sessions.sessions[index].metadata?.lifecycleState = SessionLifecycle.archived
        }
        failMember = false
        archived.removeAll()
        model.actionError = nil
        model.actionErrorTitle = nil
        model.dissolveGroup(leaderId: "leader")
        await waitUntil { !model.dissolvingLeaderIds.contains("leader") && archived == ["member-a", "leader"] }
        XCTAssertNil(model.actionError)
        XCTAssertFalse(model.canDissolveGroup(leaderId: "leader"))
        XCTAssertEqual(rowCanDissolve(in: model.listSnapshot, sessionId: "leader"), false)
        XCTAssertNil(memberBar(in: model.listSnapshot, leaderId: "leader"))
    }

    func testStandaloneArchivedSessionWithPendingRetryClearsRetryOnArchive() async throws {
        var detached = groupFixture()[1]
        detached.active = false
        detached.metadata?.groupLeaderId = nil
        detached.metadata?.lifecycleState = SessionLifecycle.archived
        let sessions = HomeFilterTestSessions([detached])
        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)
        dissolveStore.markUnconfirmed(sessionId: detached.id, leaderId: "leader")

        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        model.setStatus(.archived)
        XCTAssertEqual(model.rows.map(\.id), [detached.id])
        XCTAssertTrue(model.hasUnconfirmedArchive(sessionId: detached.id))
        model.archiveSession(sessionId: detached.id)
        await waitUntil { !model.hasUnconfirmedArchive(sessionId: detached.id) }
        XCTAssertEqual(sessions.retriedCleanupIds, [detached.id])
        XCTAssertTrue(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        XCTAssertEqual(model.rows.map(\.id), [detached.id])
    }

    func testDelayedStandaloneArchiveSuccessPreservesNewerRetry() async throws {
        let active = summary("s1", name: "Reopened peer", active: true)
        let sessions = HomeFilterTestSessions([active])
        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)
        // Pre-existing retry should be cleared when the archive that saw it succeeds.
        dissolveStore.markUnconfirmed(sessionId: "s1", leaderId: "old-leader")

        var releaseArchive: CheckedContinuation<Void, Never>?
        var archiveStarted = false
        sessions.onArchiveSession = { _ in
            archiveStarted = true
            await withCheckedContinuation { continuation in
                releaseArchive = continuation
            }
        }

        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        model.archiveSession(sessionId: "s1")
        await waitUntil { archiveStarted }

        // While the first archive response is delayed, the session reopens in place
        // and a later dissolve under a new leader records an unconfirmed retry.
        dissolveStore.markUnconfirmed(sessionId: "s1", leaderId: "heir")
        XCTAssertEqual(dissolveStore.unconfirmedIds(forLeaderId: "old-leader"), ["s1"])
        XCTAssertEqual(dissolveStore.unconfirmedIds(forLeaderId: "heir"), ["s1"])

        releaseArchive?.resume()
        releaseArchive = nil
        await waitUntil { dissolveStore.unconfirmedIds(forLeaderId: "old-leader").isEmpty }

        XCTAssertTrue(dissolveStore.isUnconfirmed("s1"))
        XCTAssertEqual(dissolveStore.unconfirmedIds(forLeaderId: "heir"), ["s1"])
    }

    func testStandaloneArchivedSessionWithHubUnconfirmedFlagExposesRetryWithEmptyLocalStore() async throws {
        var detached = groupFixture()[1]
        detached.active = false
        detached.metadata?.groupLeaderId = nil
        detached.metadata?.lifecycleState = SessionLifecycle.archived
        detached.metadata?.archiveCleanupUnconfirmed = true
        let sessions = HomeFilterTestSessions([detached])
        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)

        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        model.setStatus(.archived)
        XCTAssertEqual(model.rows.map(\.id), [detached.id])
        XCTAssertTrue(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        XCTAssertTrue(detached.isArchivable)
        XCTAssertTrue(model.hasUnconfirmedArchive(sessionId: detached.id))

        model.archiveSession(sessionId: detached.id)
        await waitUntil { sessions.retriedCleanupIds == [detached.id] }
        XCTAssertEqual(sessions.retriedCleanupIds, [detached.id])
        XCTAssertEqual(model.rows.map(\.id), [detached.id])
    }

    func testCanDissolveGroupStaysAvailableForArchivedLeaderWithHubMarkerAndEmptyLocalStore() throws {
        var rows = groupFixture().map { row -> SessionSummary in
            var copy = row
            copy.active = false
            copy.metadata?.lifecycleState = SessionLifecycle.archived
            return copy
        }
        rows[0].metadata?.archiveCleanupUnconfirmed = true
        let sessions = HomeFilterTestSessions(rows)
        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)

        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        XCTAssertTrue(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        XCTAssertTrue(model.canDissolveGroup(leaderId: "leader"))
        let prompt = try XCTUnwrap(model.dissolvePrompt(forLeaderId: "leader"))
        XCTAssertEqual(prompt.count, 1)
        XCTAssertEqual(prompt.cleanupOnlySessionIds, ["leader"])
    }

    func testDissolvePromptCapturesCleanupOnlyAcrossReopenWhileAlertIsOpen() async throws {
        var rows = groupFixture().map { row -> SessionSummary in
            var copy = row
            copy.active = false
            copy.metadata?.lifecycleState = SessionLifecycle.archived
            return copy
        }
        rows[0].metadata?.archiveCleanupUnconfirmed = true
        let sessions = HomeFilterTestSessions(rows)

        var recorded: [(String, ArchiveGroupExpectation, Bool)] = []
        let ops = SessionGroupDissolveOperations(
            archiveSession: { @MainActor id, expected, cleanupOnly in
                recorded.append((id, expected, cleanupOnly))
                throw APIError(status: 409, code: "session-reopened")
            },
            fetchSessions: { @MainActor in sessions.sessions },
            refreshSessions: {}
        )
        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: SessionGroupDissolveStore(scope: "test", defaults: nil),
            dissolveOps: ops,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        let prompt = try XCTUnwrap(model.dissolvePrompt(forLeaderId: "leader"))
        XCTAssertEqual(prompt.cleanupOnlySessionIds, ["leader"])

        // SSE reopens the leader in place while the dissolve alert is still open.
        sessions.sessions[0].active = true
        sessions.sessions[0].metadata?.lifecycleState = SessionLifecycle.running
        sessions.sessions[0].metadata?.archiveCleanupUnconfirmed = nil

        model.dissolveGroup(
            leaderId: prompt.leaderId,
            cleanupOnlySessionIds: prompt.cleanupOnlySessionIds
        )
        await waitUntil { !model.dissolvingLeaderIds.contains("leader") && model.actionError != nil }
        XCTAssertTrue(recorded.isEmpty)
        XCTAssertEqual(
            model.actionError,
            String(localized: "The leader was reopened. Review the group before dissolving it again.")
        )
    }

    func testCapturedCleanupOnlyArchiveStaysCleanupOnlyAfterReopen() async {
        var row = summary("s1", name: "Cleanup row", active: false, lifecycleState: SessionLifecycle.archived)
        row.metadata?.archiveCleanupUnconfirmed = true
        let sessions = HomeFilterTestSessions([row])
        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: SessionGroupDissolveStore(scope: "test", defaults: nil),
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        // Simulate SSE reopening the session in place while the row menu is open.
        sessions.sessions[0].active = true
        sessions.sessions[0].metadata?.lifecycleState = SessionLifecycle.running
        sessions.sessions[0].metadata?.archiveCleanupUnconfirmed = nil

        model.archiveSession(sessionId: "s1", cleanupOnly: true)
        await waitUntil { sessions.retriedCleanupIds == ["s1"] }
        XCTAssertEqual(sessions.retriedCleanupIds, ["s1"])
        XCTAssertEqual(sessions.sessions.map(\.id), ["s1"])
    }

    func testSSEConfirmedCleanupClearsLocalRetryVisibilityWithoutRefresh() async throws {
        struct StaticPerformer: HTTPPerforming {
            func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let response = HTTPURLResponse(
                    url: request.url ?? URL(string: "http://localhost")!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                return (Data(#"{"sessions":[]}"#.utf8), response)
            }
        }

        let performer = StaticPerformer()
        let baseURL = URL(string: "http://127.0.0.1:3006")!
        let credentials = InMemoryCredentialStore()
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

        func sessionEvent(
            _ id: String,
            name: String,
            active: Bool,
            metadataVersion: Int,
            lifecycleState: String?,
            groupLeaderId: String? = nil,
            archiveCleanupConfirmed: Bool? = nil
        ) throws -> SyncEvent {
            let session = Session(
                id: id,
                namespace: "default",
                seq: metadataVersion,
                createdAt: 100,
                updatedAt: 100 + metadataVersion,
                active: active,
                activeAt: 100,
                metadata: SessionMetadata(
                    path: "/work/proj",
                    host: "mac",
                    name: name,
                    machineId: "mac",
                    flavor: "claude",
                    lifecycleState: lifecycleState,
                    archiveCleanupConfirmed: archiveCleanupConfirmed,
                    groupLeaderId: groupLeaderId
                ),
                metadataVersion: metadataVersion,
                agentState: nil,
                agentStateVersion: 1,
                thinking: false,
                thinkingAt: 0,
                todos: nil,
                todosUpdatedAt: nil
            )
            let data = try HapiJSON.encoder.encode(session)
            let dataString = String(decoding: data, as: UTF8.self)
            let eventJSON = "{\"type\":\"session-updated\",\"sessionId\":\"\(id)\",\"data\":\(dataString)}"
            return try HapiJSON.decoder.decode(SyncEvent.self, from: Data(eventJSON.utf8))
        }

        sessionStore.applySessionEvent(try sessionEvent(
            "leader",
            name: "Release leader",
            active: false,
            metadataVersion: 1,
            lifecycleState: SessionLifecycle.archived,
            archiveCleanupConfirmed: true
        ))
        sessionStore.applySessionEvent(try sessionEvent(
            "member-a",
            name: "Fix login",
            active: true,
            metadataVersion: 1,
            lifecycleState: SessionLifecycle.running,
            groupLeaderId: "leader"
        ))
        sessionStore.applySessionEvent(try sessionEvent(
            "member-b",
            name: "Update docs",
            active: false,
            metadataVersion: 1,
            lifecycleState: SessionLifecycle.archived,
            groupLeaderId: "leader",
            archiveCleanupConfirmed: true
        ))

        let dissolveStore = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let ops = SessionGroupDissolveOperations(
            archiveSession: { @MainActor id, _, _ in
                if id == "member-a" {
                    throw APIError(status: 503, code: "archive-cleanup-unavailable")
                }
            },
            fetchSessions: { @MainActor in sessionStore.sessions },
            refreshSessions: {}
        )
        let model = SessionListModel(
            sessionStore: sessionStore,
            machineStore: HomeFilterTestMachines(),
            lastSeenStore: LastSeenStore(),
            dissolveStore: dissolveStore,
            dissolveOps: ops,
            nowMs: { 10_000 },
            hubUrl: "test"
        )

        model.dissolveGroup(leaderId: "leader")
        await waitUntil { !model.dissolvingLeaderIds.contains("leader") && model.actionError != nil }
        XCTAssertTrue(model.hasUnconfirmedArchive(sessionId: "member-a"))
        XCTAssertTrue(model.canDissolveGroup(leaderId: "leader"))
        XCTAssertEqual(rowCanDissolve(in: model.listSnapshot, sessionId: "leader"), true)

        // 1. Another client confirms cleanup and SSE updates member-a (no model.refresh()).
        // Bound dissolveStore prunes the settled retry physically.
        sessionStore.applySessionEvent(try sessionEvent(
            "member-a",
            name: "Fix login",
            active: false,
            metadataVersion: 3,
            lifecycleState: SessionLifecycle.archived,
            groupLeaderId: "leader",
            archiveCleanupConfirmed: true
        ))
        XCTAssertTrue(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        XCTAssertFalse(model.hasUnconfirmedArchive(sessionId: "member-a"))
        XCTAssertFalse(model.canDissolveGroup(leaderId: "leader"))
        XCTAssertEqual(rowCanDissolve(in: model.listSnapshot, sessionId: "leader"), false)
        XCTAssertNil(model.dissolvePrompt(forLeaderId: "leader"))

        // 2. Another client reopens member-a in place and later it self-archives without
        // a hub confirmation marker: the old retry must not reappear.
        sessionStore.applySessionEvent(try sessionEvent(
            "member-a",
            name: "Fix login",
            active: true,
            metadataVersion: 4,
            lifecycleState: SessionLifecycle.running,
            groupLeaderId: "leader"
        ))
        sessionStore.applySessionEvent(try sessionEvent(
            "member-a",
            name: "Fix login",
            active: false,
            metadataVersion: 5,
            lifecycleState: SessionLifecycle.archived,
            groupLeaderId: "leader"
        ))
        XCTAssertTrue(dissolveStore.allUnconfirmedSessionIds.isEmpty)
        XCTAssertFalse(model.hasUnconfirmedArchive(sessionId: "member-a"))
        XCTAssertFalse(model.canDissolveGroup(leaderId: "leader"))
        XCTAssertEqual(rowCanDissolve(in: model.listSnapshot, sessionId: "leader"), false)
        XCTAssertNil(model.dissolvePrompt(forLeaderId: "leader"))
    }
}
