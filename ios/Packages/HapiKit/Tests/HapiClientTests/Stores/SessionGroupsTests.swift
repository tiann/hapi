import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import HapiClient
import HapiProtocol
import Testing

/// Ports `web/src/lib/sessionGroups.test.ts` and the dissolve orchestration cases
/// from `web/src/components/SessionList.groups.test.tsx`.
@MainActor
@Suite("SessionGroups")
struct SessionGroupsTests {
    private func makeSession(
        _ id: String,
        active: Bool = false,
        thinking: Bool = false,
        updatedAt: Int = 0,
        createdAt: Int? = 0,
        lastUserMessageAt: Int? = nil,
        pinned: Bool? = nil,
        globalPinned: Bool? = nil,
        path: String = "/repo",
        machineId: String? = nil,
        name: String? = nil,
        groupLeaderId: String? = nil,
        lifecycleState: String? = nil,
        worktree: WorktreeMetadata? = nil,
        pendingRequestsCount: Int = 0,
        backgroundTaskCount: Int = 0,
        derivedToolWork: Bool? = nil,
        attachedJob: AttachedJob? = nil
    ) -> SessionSummary {
        SessionSummary(
            id: id,
            active: active,
            thinking: thinking,
            activeAt: 0,
            updatedAt: updatedAt,
            createdAt: createdAt,
            lastUserMessageAt: lastUserMessageAt,
            pinned: pinned,
            globalPinned: globalPinned,
            metadata: SessionSummaryMetadata(
                name: name,
                path: path,
                machineId: machineId,
                flavor: "claude",
                worktree: worktree,
                groupLeaderId: groupLeaderId,
                lifecycleState: lifecycleState
            ),
            metadataVersion: 0,
            agentStateVersion: 0,
            todosUpdatedAt: 0,
            pendingRequestsCount: pendingRequestsCount,
            backgroundTaskCount: backgroundTaskCount,
            derivedToolWork: derivedToolWork,
            attachedJob: attachedJob
        )
    }

    private nonisolated func archived(_ session: SessionSummary) -> SessionSummary {
        var copy = session
        copy.active = false
        copy.metadata?.lifecycleState = SessionLifecycle.archived
        return copy
    }

    // MARK: - layout

    @Test func nestsMembersUnderLeaderAndLeavesOtherSessionsAtTopLevel() {
        let sessions = [
            makeSession("leader"),
            makeSession("m1", groupLeaderId: "leader"),
            makeSession("solo"),
            makeSession("m2", groupLeaderId: "leader"),
        ]
        let layout = SessionGroups.layout(known: sessions, visible: sessions)

        #expect(layout.topLevel.map(\.id) == ["leader", "solo"])
        #expect(layout.membersByLeader["leader"]?.map(\.id) == ["m1", "m2"])
        #expect(layout.leaderIdByMember["m2"] == "leader")
    }

    @Test func nestsMemberInAnotherDirectoryOrMachine() {
        let sessions = [
            makeSession("leader"),
            makeSession("m1", path: "/elsewhere", machineId: "other", groupLeaderId: "leader"),
        ]
        let layout = SessionGroups.layout(known: sessions, visible: sessions)
        #expect(layout.topLevel.map(\.id) == ["leader"])
        #expect(layout.membersByLeader["leader"]?.map(\.id) == ["m1"])
    }

    @Test func keepsMemberAsOrdinaryRowWhenLeaderIsAbsent() {
        let sessions = [makeSession("m1", groupLeaderId: "deleted")]
        let layout = SessionGroups.layout(known: sessions, visible: sessions)
        #expect(layout.topLevel.map(\.id) == ["m1"])
        #expect(layout.membersByLeader.isEmpty)
    }

    @Test func bringsBackFilteredOutLeaderAsContainerForMatchingMember() {
        let leader = makeSession("leader")
        let member = makeSession("m1", groupLeaderId: "leader")
        let solo = makeSession("solo")

        let layout = SessionGroups.layout(known: [leader, member, solo], visible: [member])
        #expect(layout.topLevel.map(\.id) == ["leader"])
        #expect(layout.membersByLeader["leader"]?.map(\.id) == ["m1"])
    }

    @Test func showsOnlyMembersThatPassedFilter() {
        let leader = makeSession("leader")
        let m1 = makeSession("m1", groupLeaderId: "leader")
        let m2 = makeSession("m2", groupLeaderId: "leader")

        let layout = SessionGroups.layout(known: [leader, m1, m2], visible: [leader, m2])
        #expect(layout.membersByLeader["leader"]?.map(\.id) == ["m2"])
    }

    @Test func leavesGloballyPinnedMemberAtTopLevel() {
        let sessions = [
            makeSession("leader"),
            makeSession("m1", globalPinned: true, groupLeaderId: "leader"),
        ]
        let layout = SessionGroups.layout(known: sessions, visible: sessions)
        #expect(layout.topLevel.map(\.id) == ["leader", "m1"])
        #expect(layout.membersByLeader.isEmpty)
    }

    @Test func doesNotNestUnderASessionThatIsItselfAMember() {
        let sessions = [
            makeSession("leader"),
            makeSession("m1", groupLeaderId: "leader"),
            makeSession("stray", groupLeaderId: "m1"),
        ]
        let layout = SessionGroups.layout(known: sessions, visible: sessions)
        #expect(layout.topLevel.map(\.id) == ["leader", "stray"])
        #expect(layout.membersByLeader["leader"]?.map(\.id) == ["m1"])
    }

    // MARK: - summarizeMembers & sortMembers & search boost

    @Test func summarizesWaitingWorkingAndUnreadMembers() {
        let now = 50_000
        let members = [
            makeSession("waiting", active: true, thinking: true, pendingRequestsCount: 1),
            makeSession("working", active: true, thinking: true),
            makeSession("tools", active: true, derivedToolWork: true),
            makeSession("job", active: false, attachedJob: AttachedJob(
                key: "j", label: "Import", heartbeatAt: now - 1_000, startedAt: now - 5_000, updatedAt: now - 1_000
            )),
            makeSession("unread"),
            makeSession("quiet"),
            // Requests left on a stopped session cannot be answered.
            makeSession("stopped", active: false, pendingRequestsCount: 2),
        ]

        let status = SessionGroups.summarizeMembers(
            members,
            isUnread: { $0.id == "unread" || $0.id == "waiting" },
            nowMs: now
        )
        #expect(status == SessionGroupStatus(waiting: 1, working: 3, unread: 2))
    }

    @Test func sortsProjectPinnedMembersFirstThenOrderOrSearchScore() {
        let newer = makeSession("newer", active: true, lastUserMessageAt: 300, groupLeaderId: "leader")
        let pinned = makeSession("pinned", active: false, lastUserMessageAt: 100, pinned: true, groupLeaderId: "leader")
        let older = makeSession("older", active: true, lastUserMessageAt: 200, groupLeaderId: "leader")

        let byOrder = SessionGroups.sortMembers([older, newer, pinned], order: .default)
        #expect(byOrder.map(\.id) == ["pinned", "newer", "older"])

        let index = SessionListSearch.ScoreIndex(scores: ["older": 50, "newer": 10, "pinned": 5])
        let bySearch = SessionGroups.sortMembers([newer, older, pinned], order: .default, searchScores: index)
        #expect(bySearch.map(\.id) == ["pinned", "older", "newer"])
    }

    @Test func boostsLeaderSearchScoreToBestMemberScore() {
        let leader = makeSession("leader", name: "Release leader")
        let weak = makeSession("weak", name: "Other work", groupLeaderId: "leader")
        let exact = makeSession("exact", name: "zebra", groupLeaderId: "leader")
        let layout = SessionGroups.layout(known: [leader, weak, exact], visible: [weak, exact])
        let base = SessionListSearch.ScoreIndex(scores: ["weak": 10, "exact": 67.5])

        let boosted = SessionGroups.boostSearchScores(base, layout: layout)
        #expect(boosted.scores["leader"] == 67.5)
    }

    // MARK: - Persistence stores

    @Test func openStorePersistsPerScopeAndMigratesOnLeaderReopen() throws {
        let suite = "session-group-open-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let storeA = SessionGroupOpenStore(scope: "hubA:ns1", defaults: defaults)
        #expect(!storeA.isOpen("leader-1"))
        storeA.setOpen(true, leaderId: "leader-1")
        #expect(storeA.isOpen("leader-1"))

        let reloadedA = SessionGroupOpenStore(scope: "hubA:ns1", defaults: defaults)
        #expect(reloadedA.isOpen("leader-1"))
        let storeB = SessionGroupOpenStore(scope: "hubB:ns1", defaults: defaults)
        #expect(!storeB.isOpen("leader-1"))

        reloadedA.move(from: "leader-1", to: "leader-2")
        let afterMove = SessionGroupOpenStore(scope: "hubA:ns1", defaults: defaults)
        #expect(!afterMove.isOpen("leader-1"))
        #expect(afterMove.isOpen("leader-2"))
    }

    // MARK: - GroupDissolver

    private actor ArchiveRecorder {
        var attempted: [String] = []
        var groupLeaderIds: [String: String?] = [:]
        var failIds: Set<String>
        init(failIds: Set<String> = []) { self.failIds = failIds }
        func archive(_ id: String, groupLeaderId: String?) throws {
            attempted.append(id)
            groupLeaderIds[id] = .some(groupLeaderId)
            if failIds.contains(id) {
                throw APIError(status: 500, code: "cleanup not confirmed")
            }
        }
        func setFailIds(_ next: Set<String>) { failIds = next }
        func resetAttempted() { attempted = [] }
    }

    @Test func dissolvesMembersBeforeLeaderAndSummarizesImpact() async {
        let leader = makeSession("leader", active: true, name: "Release leader")
        let memberA = makeSession("member-a", active: true, thinking: true, groupLeaderId: "leader")
        let memberB = makeSession(
            "member-b",
            active: true,
            groupLeaderId: "leader",
            worktree: WorktreeMetadata(basePath: "/work/other", branch: "docs", name: "docs")
        )
        let memberDone = archived(makeSession("member-done", groupLeaderId: "leader"))
        let allMembers = [memberA, memberB, memberDone]

        let targets = SessionGroups.dissolveTargets(leader: leader, allMembers: allMembers, unconfirmed: [])
        #expect(targets.live.count == 3)
        let impact = SessionGroups.summarizeDissolve(targets.live, nowMs: 1_000)
        #expect(impact.working == 1)
        #expect(impact.worktree == 1)

        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder()
        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: allMembers,
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, self.archived(memberA), self.archived(memberB), memberDone] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        let attempted = await recorder.attempted
        #expect(attempted.count == 3)
        #expect(attempted.prefix(2).sorted() == ["member-a", "member-b"])
        #expect(attempted.last == "leader")
        // The hub refuses a member that left the group in the meantime.
        #expect(await recorder.groupLeaderIds == ["member-a": "leader", "member-b": "leader", "leader": nil])
        #expect(store.unconfirmedIds(forLeaderId: "leader").isEmpty)
    }

    @Test @MainActor func dissolveCountsAMemberThatLeftTheGroupAsDone() async {
        let leader = makeSession("leader", active: true)
        let moved = makeSession("moved", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder()

        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [moved],
            store: store,
            archiveSession: { id, leaderId in
                if id == "moved" { throw APIError(status: 409, code: "group_changed") }
                try await recorder.archive(id, groupLeaderId: leaderId)
            },
            fetchSessions: { [leader] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        #expect(await recorder.attempted == ["leader"])
        #expect(store.unconfirmedIds(forLeaderId: "leader").isEmpty)
    }

    @Test(arguments: [false, true]) @MainActor func dissolveOwesARefusedLeaderARetryOnlyIfItDidBefore(owed: Bool) async {
        let leader = makeSession("leader", active: true)
        let member = makeSession("member", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        if owed { store.markUnconfirmed(sessionId: "leader", leaderId: "leader") }

        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [member],
            store: store,
            archiveSession: { id, _ in
                if id == "leader" { throw APIError(status: 409, code: "group_members_running") }
            },
            fetchSessions: { [leader] },
            refreshSessions: {}
        )

        #expect(outcome == .leaderFailed(total: 2))
        #expect(store.unconfirmedIds(forLeaderId: "leader") == (owed ? ["leader"] : []))
    }

    @Test @MainActor func dissolveArchivesOnlyConfirmedSessions() async {
        let leader = makeSession("leader", active: true)
        let counted = makeSession("counted", active: true, groupLeaderId: "leader")
        let late = makeSession("late", active: true, groupLeaderId: "leader")
        let recorder = ArchiveRecorder()

        let joined = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [counted, late],
            confirmedIds: ["leader", "counted"],
            store: SessionGroupDissolveStore(scope: "test", defaults: nil),
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, late] },
            refreshSessions: {}
        )
        #expect(joined == .membersRunning(count: 1))
        #expect(await recorder.attempted == ["counted"])

        // The leader was archived when the prompt opened and was reopened since.
        let reopened = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [counted],
            confirmedIds: ["counted"],
            store: SessionGroupDissolveStore(scope: "test", defaults: nil),
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader] },
            refreshSessions: {}
        )
        #expect(reopened == .succeeded)
        #expect(await recorder.attempted == ["counted", "counted"])
    }

    @Test @MainActor func dissolveLeavesALeaderThatMovedIntoAnotherGroup() async {
        let leader = makeSession("leader", active: true)
        let member = makeSession("member", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)

        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [member],
            store: store,
            archiveSession: { id, leaderId in
                if id == "leader", leaderId == nil { throw APIError(status: 409, code: "group_changed") }
            },
            fetchSessions: { [leader] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        #expect(store.unconfirmedIds(forLeaderId: "leader").isEmpty)
    }

    @Test func keepsLeaderRunningWhenMemberArchiveFails() async {
        let leader = makeSession("leader", active: true)
        let memberA = makeSession("member-a", active: true, groupLeaderId: "leader")
        let memberB = makeSession("member-b", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder(failIds: ["member-a"])

        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA, memberB],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, memberA, memberB] },
            refreshSessions: {}
        )

        #expect(outcome == .membersFailed(failed: 1, total: 2))
        let attempted = await recorder.attempted
        #expect(attempted.sorted() == ["member-a", "member-b"])
        #expect(store.unconfirmedIds(forLeaderId: "leader") == ["member-a"])
    }

    @Test func retriesUnconfirmedMemberAfterReloadEvenWhenReadingAsArchived() async throws {
        let suite = "session-group-dissolve-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let leader = makeSession("leader", active: true)
        let memberA = makeSession("member-a", active: true, groupLeaderId: "leader")
        let memberB = makeSession("member-b", active: true, groupLeaderId: "leader")

        let firstStore = SessionGroupDissolveStore(scope: "hub:ns", defaults: defaults)
        let recorder = ArchiveRecorder(failIds: ["member-a"])
        _ = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA, memberB],
            store: firstStore,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, memberA, memberB] },
            refreshSessions: {}
        )

        // Simulate app relaunch where both members now read as archived.
        let reloadedStore = SessionGroupDissolveStore(scope: "hub:ns", defaults: defaults)
        #expect(reloadedStore.unconfirmedIds(forLeaderId: "leader") == ["member-a"])
        await recorder.setFailIds([])
        await recorder.resetAttempted()

        let archivedA = archived(memberA)
        let archivedB = archived(memberB)
        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [archivedA, archivedB],
            store: reloadedStore,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, archivedA, archivedB] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        #expect(await recorder.attempted == ["member-a", "leader"])
        #expect(reloadedStore.unconfirmedIds(forLeaderId: "leader").isEmpty)
    }

    @Test func keepsLeaderRunningWhenMemberJoinedReopenedOrIsStarting() async {
        let leader = makeSession("leader", active: true)
        let memberA = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder()

        // 1. Late-joined active member
        let joined = makeSession("member-late", active: true, groupLeaderId: "leader")
        let outcomeJoined = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, self.archived(memberA), joined] },
            refreshSessions: {}
        )
        #expect(outcomeJoined == .membersRunning(count: 1))
        #expect(await recorder.attempted == ["member-a"])

        // 2. Starting member (inactive, no lifecycleState, created within 2 min)
        await recorder.resetAttempted()
        let starting = makeSession("member-starting", active: false, createdAt: 100_000, groupLeaderId: "leader")
        let outcomeStarting = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, self.archived(memberA), starting] },
            refreshSessions: {},
            nowMs: { 100_000 + 30_000 }
        )
        #expect(outcomeStarting == .membersRunning(count: 1))
        #expect(await recorder.attempted == ["member-a"])

        // 3. Re-check fetch failure
        await recorder.resetAttempted()
        let outcomeUnchecked = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { throw URLError(.notConnectedToInternet) },
            refreshSessions: {}
        )
        #expect(outcomeUnchecked == .uncheckedMembers)
        #expect(await recorder.attempted == ["member-a"])
    }

    @Test func retainsRetryWhenLeaderArchiveFailsEvenOnceWholeGroupReadsAsArchived() async {
        let leader = makeSession("leader", active: true)
        let memberA = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder(failIds: ["leader"])

        let first = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberA],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [leader, self.archived(memberA)] },
            refreshSessions: {}
        )
        #expect(first == .leaderFailed(total: 2))
        #expect(store.unconfirmedIds(forLeaderId: "leader") == ["leader"])

        // Whole group now reads as archived, yet leader still gets retried.
        await recorder.setFailIds([])
        await recorder.resetAttempted()
        let second = await GroupDissolver.dissolve(
            leader: archived(leader),
            allMembers: [archived(memberA)],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [self.archived(leader), self.archived(memberA)] },
            refreshSessions: {}
        )
        #expect(second == .succeeded)
        #expect(await recorder.attempted == ["leader"])
        #expect(store.unconfirmedIds(forLeaderId: "leader").isEmpty)

        // Nothing left to dissolve once confirmed.
        let third = await GroupDissolver.dissolve(
            leader: archived(leader),
            allMembers: [archived(memberA)],
            store: store,
            archiveSession: { id, leaderId in try await recorder.archive(id, groupLeaderId: leaderId) },
            fetchSessions: { [] },
            refreshSessions: {}
        )
        #expect(third == .nothingToDissolve)
    }
}
