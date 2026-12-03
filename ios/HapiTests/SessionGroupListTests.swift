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

    private func memberBar(in snapshot: SessionListSnapshot, leaderId: String) -> SessionGroupMembersBarUI? {
        for item in snapshot.pinnedItems + snapshot.recentItems {
            if case .groupMembersBar(let bar) = item, bar.leaderId == leaderId {
                return bar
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

    func testFoldsMembersByDefaultPersistsOpenStateAndShowsProjectAndMachineSubtitles() throws {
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
        XCTAssertEqual(expandedMembers[0].detailSubtitle, "proj")
        XCTAssertEqual(expandedMembers[1].detailSubtitle, "other · debian")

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
        XCTAssertTrue(expanded[0].isPinnedInGroup)
        XCTAssertFalse(expanded[1].isPinnedInGroup)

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
            archiveSession: { @MainActor id in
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
        XCTAssertTrue(bar.canDissolve)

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
        XCTAssertNil(memberBar(in: model.listSnapshot, leaderId: "leader"))
    }
}
