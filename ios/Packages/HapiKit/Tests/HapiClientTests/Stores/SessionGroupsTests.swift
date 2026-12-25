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
        var expectations: [String: ArchiveGroupExpectation] = [:]
        var cleanupOnlyById: [String: Bool] = [:]
        var fetchCount = 0
        var failIds: Set<String>
        var membershipChangedIds: Set<String>
        var sessionReopenedIds: Set<String>
        init(
            failIds: Set<String> = [],
            membershipChangedIds: Set<String> = [],
            sessionReopenedIds: Set<String> = []
        ) {
            self.failIds = failIds
            self.membershipChangedIds = membershipChangedIds
            self.sessionReopenedIds = sessionReopenedIds
        }
        func recordFetch() { fetchCount += 1 }
        func archive(_ id: String, expectedGroup: ArchiveGroupExpectation, cleanupOnly: Bool = false) throws {
            attempted.append(id)
            expectations[id] = expectedGroup
            cleanupOnlyById[id] = cleanupOnly
            if membershipChangedIds.contains(id) {
                throw APIError(status: 409, code: "group-membership-changed")
            }
            if sessionReopenedIds.contains(id) {
                throw APIError(status: 409, code: "session-reopened")
            }
            if failIds.contains(id) {
                throw APIError(status: 500, code: "cleanup not confirmed")
            }
        }
        func setFailIds(_ next: Set<String>) { failIds = next }
        func resetAttempted() {
            attempted = []
            expectations = [:]
            cleanupOnlyById = [:]
        }
    }

    private actor OverlapGate {
        private var oldStarted = false
        private var startedWaiter: CheckedContinuation<Void, Never>?
        private var oldReleased = false
        private var releaseWaiter: CheckedContinuation<Void, Never>?

        func pauseOldAttempt() async {
            oldStarted = true
            startedWaiter?.resume()
            startedWaiter = nil
            if !oldReleased {
                await withCheckedContinuation { continuation in
                    releaseWaiter = continuation
                }
            }
        }

        func waitUntilOldStarted() async {
            if oldStarted { return }
            await withCheckedContinuation { continuation in
                startedWaiter = continuation
            }
        }

        func releaseOld() {
            oldReleased = true
            releaseWaiter?.resume()
            releaseWaiter = nil
        }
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, self.archived(memberA), self.archived(memberB), memberDone] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        let attempted = await recorder.attempted
        #expect(attempted.count == 3)
        #expect(attempted.prefix(2).sorted() == ["member-a", "member-b"])
        #expect(attempted.last == "leader")
        let expectations = await recorder.expectations
        #expect(expectations["member-a"] == .member(leaderId: "leader"))
        #expect(expectations["member-b"] == .member(leaderId: "leader"))
        #expect(expectations["leader"] == .leader)
        #expect(store.allUnconfirmedSessionIds.isEmpty)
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, memberA, memberB] },
            refreshSessions: {}
        )

        #expect(outcome == .membersFailed(failed: 1, total: 2))
        let attempted = await recorder.attempted
        #expect(attempted.sorted() == ["member-a", "member-b"])
        #expect(store.allUnconfirmedSessionIds == ["member-a"])
        #expect(store.unconfirmedIds(forLeaderId: "leader") == ["member-a"])
    }

    @Test func abortsDissolveAndRefreshesWhenDetachedMemberReturnsMembershipChanged() async {
        let leader = makeSession("leader", active: true)
        let detached = makeSession("member-left", active: true, groupLeaderId: "leader")
        let staying = makeSession("member-stay", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder(membershipChangedIds: ["member-left"])
        var refreshed = 0

        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [detached, staying],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, detached, staying] },
            refreshSessions: { refreshed += 1 }
        )

        #expect(outcome == .membershipChanged)
        #expect(refreshed == 1)
        let attempted = await recorder.attempted
        #expect(attempted.sorted() == ["member-left", "member-stay"])
        #expect(!attempted.contains("leader"))
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func retriesPreUpgradePersistedUnconfirmedMemberAfterReloadAndTakeover() async throws {
        let suite = "session-group-dissolve-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        // Seed the exact base-client `[leaderId: [sessionId]]` format persisted prior to upgrade.
        let seeded = try JSONEncoder().encode(["leader": ["member-a"]])
        defaults.set(seeded, forKey: SessionGroupDissolveStore.keyPrefix + "hub:ns")

        let reloadedStore = SessionGroupDissolveStore(scope: "hub:ns", defaults: defaults)
        #expect(reloadedStore.allUnconfirmedSessionIds == ["member-a"])
        let recorder = ArchiveRecorder()

        // Leadership takeover moved member-a under `heir` while it already reads as archived.
        let promotedHeir = makeSession("heir", active: true)
        let archivedA = archived(makeSession("member-a", groupLeaderId: "heir"))
        let archivedOldLeader = archived(makeSession("leader", groupLeaderId: "heir"))
        let outcome = await GroupDissolver.dissolve(
            leader: promotedHeir,
            allMembers: [archivedA, archivedOldLeader],
            store: reloadedStore,
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [promotedHeir, archivedA, archivedOldLeader] },
            refreshSessions: {}
        )

        #expect(outcome == .succeeded)
        #expect(await recorder.attempted == ["member-a", "heir"])
        let expectations = await recorder.expectations
        #expect(expectations["member-a"] == .member(leaderId: "heir"))
        #expect(expectations["heir"] == .leader)
        #expect(reloadedStore.allUnconfirmedSessionIds.isEmpty)
        #expect(reloadedStore.unconfirmedByLeader.isEmpty)
    }

    @Test func rejectedStaleDissolvePreservesConcurrentNewLeaderRetry() async {
        let oldLeader = makeSession("old-leader", active: true)
        let staleMember = makeSession("member-a", active: true, groupLeaderId: "old-leader")
        let heir = makeSession("heir", active: true)
        let movedMember = makeSession("member-a", active: true, groupLeaderId: "heir")

        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let oldRecorder = ArchiveRecorder(membershipChangedIds: ["member-a"])
        let newFailRecorder = ArchiveRecorder(failIds: ["member-a"])

        // 1. Old leader starts dissolving; its request stays in flight.
        let oldTask = Task {
            await GroupDissolver.dissolve(
                leader: oldLeader,
                allMembers: [staleMember],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    await gate.pauseOldAttempt()
                    try await oldRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [oldLeader, staleMember] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()
        #expect(store.unconfirmedIds(forLeaderId: "old-leader") == ["member-a"])

        // 2. While old dissolve is in flight, new leader dissolves and fails to confirm cleanup.
        let newOutcome = await GroupDissolver.dissolve(
            leader: heir,
            allMembers: [movedMember],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await newFailRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [heir, movedMember] },
            refreshSessions: {}
        )
        #expect(newOutcome == .membersFailed(failed: 1, total: 1))
        #expect(store.unconfirmedIds(forLeaderId: "heir") == ["member-a"])

        // 3. Old dissolve fails with 409: only old-leader's entry is cleared; heir's retry survives.
        await gate.releaseOld()
        let oldOutcome = await oldTask.value
        #expect(oldOutcome == .membershipChanged)
        #expect(store.unconfirmedIds(forLeaderId: "old-leader").isEmpty)
        #expect(store.unconfirmedIds(forLeaderId: "heir") == ["member-a"])
        #expect(store.allUnconfirmedSessionIds == ["member-a"])

        // 4. Subsequent dissolve under heir still retries archived-looking member-a and clears all buckets.
        let retryRecorder = ArchiveRecorder()
        let archivedMoved = archived(movedMember)
        let retryOutcome = await GroupDissolver.dissolve(
            leader: heir,
            allMembers: [archivedMoved],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await retryRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [heir, archivedMoved] },
            refreshSessions: {}
        )
        #expect(retryOutcome == .succeeded)
        #expect(await retryRecorder.attempted == ["member-a", "heir"])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
        #expect(store.unconfirmedByLeader.isEmpty)
    }

    @Test func rejectedSameLeaderDissolvePreservesSiblingFailedCleanupRetry() async {
        let leader = makeSession("leader", active: true)
        let member = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let rejectedRecorder = ArchiveRecorder(membershipChangedIds: ["member-a"])
        let failedRecorder = ArchiveRecorder(failIds: ["member-a"])

        // 1. First dissolve attempt under leader pauses in flight.
        let firstTask = Task {
            await GroupDissolver.dissolve(
                leader: leader,
                allMembers: [member],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    await gate.pauseOldAttempt()
                    try await rejectedRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [leader, member] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()

        // 2. Second dissolve attempt under the SAME leader fails cleanup.
        let secondOutcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [member],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await failedRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, member] },
            refreshSessions: {}
        )
        #expect(secondOutcome == .membersFailed(failed: 1, total: 1))

        // 3. First attempt returns 409: only the rejected attempt is removed; second attempt's retry remains.
        await gate.releaseOld()
        let firstOutcome = await firstTask.value
        #expect(firstOutcome == .membershipChanged)
        #expect(store.unconfirmedIds(forLeaderId: "leader") == ["member-a"])
        #expect(store.allUnconfirmedSessionIds == ["member-a"])

        // 4. Confirmed cleanup clears the surviving retry cleanly.
        store.clearUnconfirmed(sessionId: "member-a")
        #expect(store.allUnconfirmedSessionIds.isEmpty)
        #expect(store.unconfirmedByLeader.isEmpty)
    }

    @Test func rejectedAttemptClearsMovedEntryAfterLeaderReopensUnderNewId() async {
        let oldLeader = makeSession("old-leader", active: false, lifecycleState: SessionLifecycle.archived)
        let member = makeSession("member-a", active: true, groupLeaderId: "old-leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let rejectedRecorder = ArchiveRecorder(membershipChangedIds: ["member-a"])

        let task = Task {
            await GroupDissolver.dissolve(
                leader: oldLeader,
                allMembers: [member],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    await gate.pauseOldAttempt()
                    try await rejectedRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [oldLeader, member] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()
        #expect(store.unconfirmedIds(forLeaderId: "old-leader") == ["member-a"])

        // Leader reopens under a superseding ID while the member archive is in flight.
        store.moveLeader(from: "old-leader", to: "reopened-leader")
        #expect(store.unconfirmedIds(forLeaderId: "old-leader").isEmpty)
        #expect(store.unconfirmedIds(forLeaderId: "reopened-leader") == ["member-a"])

        // Hub rejects the delayed request with 409: token lookup must clear the moved entry.
        await gate.releaseOld()
        let outcome = await task.value
        #expect(outcome == .membershipChanged)
        #expect(store.allUnconfirmedSessionIds.isEmpty)
        #expect(store.unconfirmedByLeader.isEmpty)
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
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
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, self.archived(memberA)] },
            refreshSessions: {}
        )
        #expect(first == .leaderFailed(total: 2))
        #expect(store.allUnconfirmedSessionIds == ["leader"])

        // Whole group now reads as archived, yet leader still gets retried.
        await recorder.setFailIds([])
        await recorder.resetAttempted()
        let second = await GroupDissolver.dissolve(
            leader: archived(leader),
            allMembers: [archived(memberA)],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [self.archived(leader), self.archived(memberA)] },
            refreshSessions: {}
        )
        #expect(second == .succeeded)
        #expect(await recorder.attempted == ["leader"])
        #expect(store.allUnconfirmedSessionIds.isEmpty)

        // Nothing left to dissolve once confirmed.
        let third = await GroupDissolver.dissolve(
            leader: archived(leader),
            allMembers: [archived(memberA)],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [] },
            refreshSessions: {}
        )
        #expect(third == .nothingToDissolve)
    }

    @Test func delayedMemberArchiveSuccessPreservesNewerRetryAfterReopenAndPromotion() async {
        let oldLeader = makeSession("old-leader", active: true)
        let member = makeSession("member-a", active: true, groupLeaderId: "old-leader")
        let heir = makeSession("heir", active: true)
        let movedMember = makeSession("member-a", active: true, groupLeaderId: "heir")
        let demotedOldLeader = makeSession("old-leader", active: true, groupLeaderId: "heir")

        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let firstRecorder = ArchiveRecorder()
        let secondFailRecorder = ArchiveRecorder(failIds: ["member-a"])

        // 1. First dissolve starts for member-a under old-leader and pauses before HTTP response returns.
        let firstTask = Task {
            await GroupDissolver.dissolve(
                leader: oldLeader,
                allMembers: [member],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    if id == "member-a" {
                        await gate.pauseOldAttempt()
                    }
                    try await firstRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [demotedOldLeader, self.archived(movedMember)] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()

        // 2. Hub archived member-a, another client reopened it in place and promoted heir,
        // and a second dissolve under heir fails cleanup for the reopened member-a.
        let secondOutcome = await GroupDissolver.dissolve(
            leader: heir,
            allMembers: [movedMember],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await secondFailRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [heir, movedMember] },
            refreshSessions: {}
        )
        #expect(secondOutcome == .membersFailed(failed: 1, total: 1))
        #expect(store.unconfirmedIds(forLeaderId: "heir") == ["member-a"])

        // 3. First dissolve's delayed success arrives; it must not clear heir's newer retry.
        await gate.releaseOld()
        let firstOutcome = await firstTask.value
        #expect(firstOutcome == .membershipChanged)
        #expect(store.unconfirmedIds(forLeaderId: "heir") == ["member-a"])
        #expect(store.allUnconfirmedSessionIds == ["member-a"])

        // 4. Subsequent dissolve under heir still retries archived-looking member-a and clears it.
        let retryRecorder = ArchiveRecorder()
        let archivedMoved = archived(movedMember)
        let retryOutcome = await GroupDissolver.dissolve(
            leader: heir,
            allMembers: [archivedMoved],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await retryRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [heir, archivedMoved] },
            refreshSessions: {}
        )
        #expect(retryOutcome == .succeeded)
        #expect(await retryRecorder.attempted == ["member-a", "heir"])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func delayedLeaderArchiveSuccessPreservesNewerRetryAfterReopen() async {
        let leader = makeSession("leader", active: true)
        let memberA = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let firstRecorder = ArchiveRecorder()
        let secondFailRecorder = ArchiveRecorder(failIds: ["leader"])

        // 1. First dissolve archives member-a and pauses during the leader archive response.
        let firstTask = Task {
            await GroupDissolver.dissolve(
                leader: leader,
                allMembers: [memberA],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    if id == "leader" {
                        await gate.pauseOldAttempt()
                    }
                    try await firstRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [leader, self.archived(memberA)] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()

        // 2. Leader is reopened in place under the same ID and a second dissolve fails leader cleanup.
        let secondOutcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [archived(memberA)],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await secondFailRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, self.archived(memberA)] },
            refreshSessions: {}
        )
        #expect(secondOutcome == .leaderFailed(total: 1))

        // 3. First dissolve's delayed leader success arrives; the newer failed retry survives.
        await gate.releaseOld()
        let firstOutcome = await firstTask.value
        #expect(firstOutcome == .succeeded)
        #expect(store.allUnconfirmedSessionIds == ["leader"])
    }

    @Test func standaloneArchiveOvertakingPendingDissolvePreservesFailureRetry() async {
        let leader = makeSession("leader", active: true)
        let member = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let gate = OverlapGate()
        let failRecorder = ArchiveRecorder(failIds: ["member-a"])

        // 1. Dissolve starts for member-a and pauses before reaching the hub.
        let dissolveTask = Task {
            await GroupDissolver.dissolve(
                leader: leader,
                allMembers: [member],
                store: store,
                archiveSession: { id, expected, cleanupOnly in
                    await gate.pauseOldAttempt()
                    try await failRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
                },
                fetchSessions: { [leader, member] },
                refreshSessions: {}
            )
        }
        await gate.waitUntilOldStarted()

        // 2. Standalone archive overtakes the pending dissolve and succeeds first.
        let standaloneSnapshot = store.captureSnapshot(sessionId: "member-a")
        store.clearCaptured(standaloneSnapshot)
        #expect(store.isUnconfirmed("member-a"))

        // 3. Member reopens in place, delayed dissolve arrives and fails cleanup;
        // its attempt token is still intact so failAttempt persists the retry.
        await gate.releaseOld()
        let outcome = await dissolveTask.value
        #expect(outcome == .membersFailed(failed: 1, total: 1))
        #expect(store.unconfirmedIds(forLeaderId: "leader") == ["member-a"])
        #expect(store.allUnconfirmedSessionIds == ["member-a"])

        // 4. Subsequent standalone archive captures and clears the failed retry cleanly.
        let retrySnapshot = store.captureSnapshot(sessionId: "member-a")
        store.clearCaptured(retrySnapshot)
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func hubUnconfirmedMarkerDrivesRetryAndBlocksLeaderDissolveWithoutLocalState() async {
        let leader = makeSession("leader", active: true)
        var hubUnconfirmedMemberDraft = archived(makeSession("member-a", groupLeaderId: "leader"))
        hubUnconfirmedMemberDraft.metadata?.archiveCleanupUnconfirmed = true
        let hubUnconfirmedMember = hubUnconfirmedMemberDraft
        let activeMember = makeSession("member-b", active: true, groupLeaderId: "leader")

        let store = SessionGroupDissolveStore(scope: "hub:ns", defaults: nil)
        let firstRecorder = ArchiveRecorder()
        let blockedOutcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [activeMember],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await firstRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, hubUnconfirmedMember, self.archived(activeMember)] },
            refreshSessions: {}
        )
        #expect(blockedOutcome == .membersRunning(count: 1))
        #expect(await firstRecorder.attempted == ["member-b"])

        // Next dissolve retries the archived-looking hub-unconfirmed member and then stops the leader.
        let retryRecorder = ArchiveRecorder()
        var confirmedMemberDraft = hubUnconfirmedMember
        confirmedMemberDraft.metadata?.archiveCleanupUnconfirmed = nil
        let confirmedMember = confirmedMemberDraft
        let retryOutcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [hubUnconfirmedMember],
            store: store,
            archiveSession: { id, expected, cleanupOnly in try await retryRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly) },
            fetchSessions: { [leader, confirmedMember] },
            refreshSessions: {}
        )
        #expect(retryOutcome == .succeeded)
        #expect(await retryRecorder.attempted == ["member-a", "leader"])
        #expect(await retryRecorder.cleanupOnlyById == ["member-a": true, "leader": false])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func cleanupOnlyMemberReopenedAbortsBeforeLeaderWithoutRetainingRetry() async {
        let leader = makeSession("leader", active: true)
        var reopenedMemberDraft = archived(makeSession("member-a", groupLeaderId: "leader"))
        reopenedMemberDraft.metadata?.archiveCleanupUnconfirmed = true
        let reopenedMember = reopenedMemberDraft
        let activeMember = makeSession("member-b", active: true, groupLeaderId: "leader")

        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder(sessionReopenedIds: ["member-a"])
        let outcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [reopenedMember, activeMember],
            store: store,
            archiveSession: { id, expected, cleanupOnly in
                try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: {
                await recorder.recordFetch()
                return [leader, reopenedMember, activeMember]
            },
            refreshSessions: {}
        )
        #expect(outcome == .membersRunning(count: 1))
        #expect(await recorder.fetchCount == 0)
        #expect(await recorder.attempted.sorted() == ["member-a", "member-b"])
        #expect(await recorder.cleanupOnlyById == ["member-a": true, "member-b": false])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func cleanupOnlyLeaderReopenedDuringMemberArchiveIsNotStopped() async {
        var archivedLeaderDraft = archived(makeSession("leader"))
        archivedLeaderDraft.metadata?.archiveCleanupUnconfirmed = true
        let archivedLeader = archivedLeaderDraft
        let reopenedLeader = makeSession("leader", active: true)
        let activeMember = makeSession("member-a", active: true, groupLeaderId: "leader")
        let archivedMember = archived(activeMember)

        // 1. Pre-leader fetchSessions observes the reopened leader -> stops before archiving leader.
        let store1 = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder1 = ArchiveRecorder()
        let outcome1 = await GroupDissolver.dissolve(
            leader: archivedLeader,
            allMembers: [activeMember],
            store: store1,
            archiveSession: { id, expected, cleanupOnly in
                try await recorder1.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: { [reopenedLeader, archivedMember] },
            refreshSessions: {}
        )
        #expect(outcome1 == .leaderReopened)
        #expect(await recorder1.attempted == ["member-a"])
        #expect(store1.allUnconfirmedSessionIds.isEmpty)

        // 2. Reopen races after fetchSessions -> sends cleanupOnly: true and handles 409 session-reopened.
        let store2 = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder2 = ArchiveRecorder(sessionReopenedIds: ["leader"])
        let outcome2 = await GroupDissolver.dissolve(
            leader: archivedLeader,
            allMembers: [activeMember],
            store: store2,
            archiveSession: { id, expected, cleanupOnly in
                try await recorder2.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: { [archivedLeader, archivedMember] },
            refreshSessions: {}
        )
        #expect(outcome2 == .leaderReopened)
        #expect(await recorder2.attempted == ["member-a", "leader"])
        #expect(await recorder2.cleanupOnlyById == ["member-a": false, "leader": true])
        #expect(store2.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func forcedCleanupOnlyIdsProtectLeaderReopenedWhilePromptWasOpen() async {
        let reopenedLeader = makeSession("leader", active: true)
        let archivedMember = archived(makeSession("member-a", groupLeaderId: "leader"))
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let recorder = ArchiveRecorder(sessionReopenedIds: ["leader"])

        // Prompt captured leader as cleanup-only before SSE reopened it;
        // even if fetchSessions still had an archived snapshot, cleanupOnly: true is sent.
        var staleArchivedLeaderDraft = archived(makeSession("leader"))
        staleArchivedLeaderDraft.metadata?.archiveCleanupUnconfirmed = true
        let staleArchivedLeader = staleArchivedLeaderDraft
        let outcome = await GroupDissolver.dissolve(
            leader: reopenedLeader,
            allMembers: [archivedMember],
            store: store,
            cleanupOnlySessionIds: ["leader"],
            archiveSession: { id, expected, cleanupOnly in
                try await recorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: { [staleArchivedLeader, archivedMember] },
            refreshSessions: {}
        )
        #expect(outcome == .leaderReopened)
        #expect(await recorder.attempted == ["leader"])
        #expect(await recorder.cleanupOnlyById == ["leader": true])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }

    @Test func reconcilesSettledLocalRetryWhenAnotherClientConfirmsCleanupWhilePreservingLaterAttempts() async {
        let leader = makeSession("leader", active: true)
        let memberV1 = makeSession("member-a", active: true, groupLeaderId: "leader")
        let store = SessionGroupDissolveStore(scope: "test", defaults: nil)
        let failRecorder = ArchiveRecorder(failIds: ["member-a"])

        let failedOutcome = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [memberV1],
            store: store,
            archiveSession: { id, expected, cleanupOnly in
                try await failRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: { [leader, memberV1] },
            refreshSessions: {}
        )
        #expect(failedOutcome == .membersFailed(failed: 1, total: 1))
        #expect(store.isUnconfirmed("member-a"))

        // Another client confirms cleanup -> hub advances metadataVersion and marks archiveCleanupConfirmed.
        var confirmedV3Draft = archived(memberV1)
        confirmedV3Draft.metadataVersion = 3
        confirmedV3Draft.metadata?.archiveCleanupConfirmed = true
        let confirmedV3 = confirmedV3Draft
        store.reconcileConfirmedCleanups([leader, confirmedV3])
        #expect(store.allUnconfirmedSessionIds.isEmpty)

        // Later attempt after reopen at metadataVersion 4 fails; stale v3 confirmation must not clear it.
        var reopenedV4Draft = makeSession("member-a", active: true, groupLeaderId: "leader")
        reopenedV4Draft.metadataVersion = 4
        let reopenedV4 = reopenedV4Draft
        let laterFail = await GroupDissolver.dissolve(
            leader: leader,
            allMembers: [reopenedV4],
            store: store,
            archiveSession: { id, expected, cleanupOnly in
                try await failRecorder.archive(id, expectedGroup: expected, cleanupOnly: cleanupOnly)
            },
            fetchSessions: { [leader, reopenedV4] },
            refreshSessions: {}
        )
        #expect(laterFail == .membersFailed(failed: 1, total: 1))
        store.reconcileConfirmedCleanups([leader, confirmedV3])
        #expect(store.isUnconfirmed("member-a"))

        // Confirmation from the later archive (metadataVersion 6) reconciles and clears it.
        var confirmedV6Draft = confirmedV3
        confirmedV6Draft.metadataVersion = 6
        let confirmedV6 = confirmedV6Draft
        store.reconcileConfirmedCleanups([leader, confirmedV6])
        #expect(store.allUnconfirmedSessionIds.isEmpty)
    }
}
