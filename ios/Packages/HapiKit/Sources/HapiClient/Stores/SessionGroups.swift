import Foundation
import HapiProtocol
import Observation

/// Result of laying out two-level session groups (`web/src/lib/sessionGroups.ts`).
///
/// A session that spawns peers (`spawn_peer`) leads a group; spawned sessions
/// carry hub-owned `metadata.groupLeaderId`. The list nests members under their
/// leader instead of showing them as rows of their own.
public struct SessionGroupLayout: Equatable, Sendable {
    /// Rows the list sections work with: ungrouped sessions, globally-pinned
    /// members, and leaders (including filtered-out leaders kept as containers
    /// for matching members).
    public let topLevel: [SessionSummary]
    /// Visible members to nest under each leader, in the order of `visible`.
    public let membersByLeader: [String: [SessionSummary]]
    /// Inverse map from nested member id to its leader id.
    public let leaderIdByMember: [String: String]

    public init(
        topLevel: [SessionSummary],
        membersByLeader: [String: [SessionSummary]],
        leaderIdByMember: [String: String]
    ) {
        self.topLevel = topLevel
        self.membersByLeader = membersByLeader
        self.leaderIdByMember = leaderIdByMember
    }
}

/// Counts of group members needing attention or still active
/// (`web/src/lib/sessionGroups.ts` `SessionGroupStatus`).
public struct SessionGroupStatus: Equatable, Hashable, Sendable {
    /// Active members waiting on an approval or an answer.
    public var waiting: Int
    /// Active working members (thinking, background tasks, open tool work, or fresh running job).
    public var working: Int
    /// Members with unread content.
    public var unread: Int

    public init(waiting: Int = 0, working: Int = 0, unread: Int = 0) {
        self.waiting = waiting
        self.working = working
        self.unread = unread
    }
}

/// What dissolving a group interrupts, counted over the sessions it would archive
/// (`web/src/lib/sessionGroups.ts` `GroupDissolveImpact`).
public struct GroupDissolveImpact: Equatable, Hashable, Sendable {
    public var waiting: Int
    public var working: Int
    public var unread: Int
    /// Sessions in a git worktree, where unmerged work is easy to leave behind.
    public var worktree: Int

    public init(waiting: Int = 0, working: Int = 0, unread: Int = 0, worktree: Int = 0) {
        self.waiting = waiting
        self.working = working
        self.unread = unread
        self.worktree = worktree
    }
}

/// Pure session-group layout, ranking, and summarization helpers
/// (faithful port of `web/src/lib/sessionGroups.ts` and `SessionList.tsx`).
public enum SessionGroups {
    /// Partition `visible` into top-level rows and members nested under their leader.
    ///
    /// - Parameters:
    ///   - known: Every session the list may show under the current status filter,
    ///     before search, unread, and machine filters. A leader absent from `known`
    ///     (deleted or hidden by Show) leaves its members as ordinary rows.
    ///   - visible: The sessions that passed all active filters and search.
    public static func layout(
        known: [SessionSummary],
        visible: [SessionSummary]
    ) -> SessionGroupLayout {
        var knownById: [String: SessionSummary] = [:]
        knownById.reserveCapacity(known.count)
        for session in known {
            knownById[session.id] = session
        }
        let visibleIds = Set(visible.map(\.id))

        var topLevel: [SessionSummary] = []
        var membersByLeader: [String: [SessionSummary]] = [:]
        var leaderIdByMember: [String: String] = [:]
        var containers: [SessionSummary] = []

        for session in visible {
            guard let leader = resolveLeader(for: session, knownById: knownById) else {
                topLevel.append(session)
                continue
            }
            leaderIdByMember[session.id] = leader.id
            if membersByLeader[leader.id] != nil {
                membersByLeader[leader.id]?.append(session)
            } else {
                membersByLeader[leader.id] = [session]
                // A matching member keeps its filtered-out leader as the row it nests under.
                if !visibleIds.contains(leader.id) {
                    containers.append(leader)
                }
            }
        }

        return SessionGroupLayout(
            topLevel: topLevel + containers,
            membersByLeader: membersByLeader,
            leaderIdByMember: leaderIdByMember
        )
    }

    private static func resolveLeader(
        for session: SessionSummary,
        knownById: [String: SessionSummary]
    ) -> SessionSummary? {
        // A globally pinned member stays in the pinned section where it was put.
        if session.globalPinned == true { return nil }
        guard let leaderId = session.metadata?.groupLeaderId,
              !leaderId.isEmpty,
              leaderId != session.id
        else { return nil }
        guard let leader = knownById[leaderId] else { return nil }
        // A leader that is itself a member would hide its own members, so it does not count.
        if let leadersLeader = leader.metadata?.groupLeaderId, !leadersLeader.isEmpty {
            return nil
        }
        return leader
    }

    /// Every member of every leader across `sessions`, regardless of filters or pins
    /// (`collectGroupMembers` in `web/src/lib/sessionGroups.ts`).
    public static func collectMembers(from sessions: [SessionSummary]) -> [String: [SessionSummary]] {
        var membersByLeader: [String: [SessionSummary]] = [:]
        for session in sessions {
            guard let leaderId = session.metadata?.groupLeaderId,
                  !leaderId.isEmpty,
                  leaderId != session.id
            else { continue }
            membersByLeader[leaderId, default: []].append(session)
        }
        return membersByLeader
    }

    /// Summarize member states for the folded/expanded group bar.
    public static func summarizeMembers(
        _ members: [SessionSummary],
        isUnread: (SessionSummary) -> Bool,
        nowMs: Int = Int(Date().timeIntervalSince1970 * 1000)
    ) -> SessionGroupStatus {
        var status = SessionGroupStatus()
        for member in members {
            if member.active && member.pendingRequestsCount > 0 {
                status.waiting += 1
            } else if member.hasAgentForegroundWork
                || (member.active && member.derivedToolWork == true)
                || member.hasInProgressJob(nowMs: nowMs)
            {
                status.working += 1
            }
            if isUnread(member) {
                status.unread += 1
            }
        }
        return status
    }

    /// Summarize what dissolving `sessions` would interrupt.
    public static func summarizeDissolve(
        _ sessions: [SessionSummary],
        nowMs: Int = Int(Date().timeIntervalSince1970 * 1000)
    ) -> GroupDissolveImpact {
        let base = summarizeMembers(sessions, isUnread: { _ in false }, nowMs: nowMs)
        let worktree = sessions.filter { $0.metadata?.worktree != nil }.count
        return GroupDissolveImpact(
            waiting: base.waiting,
            working: base.working,
            unread: base.unread,
            worktree: worktree
        )
    }

    /// Promote each leader's search score to the maximum of its own score and
    /// its matching members' scores, so search ranks a group by its best match.
    public static func boostSearchScores(
        _ index: SessionListSearch.ScoreIndex,
        layout: SessionGroupLayout
    ) -> SessionListSearch.ScoreIndex {
        guard !layout.membersByLeader.isEmpty else { return index }
        var scores = index.scores
        for (leaderId, members) in layout.membersByLeader {
            var best = scores[leaderId] ?? 0
            for member in members {
                if let memberScore = scores[member.id], memberScore > best {
                    best = memberScore
                }
            }
            if best > 0 {
                scores[leaderId] = best
            }
        }
        return SessionListSearch.ScoreIndex(scores: scores)
    }

    /// Order a leader's nested members: project-pinned members lead, then
    /// search relevance (when searching) or the list's configured sort order.
    public static func sortMembers(
        _ members: [SessionSummary],
        order: SessionListOrder,
        searchScores: SessionListSearch.ScoreIndex? = nil
    ) -> [SessionSummary] {
        members.sorted { lhs, rhs in
            if (lhs.pinned == true) != (rhs.pinned == true) {
                return lhs.pinned == true
            }
            if let searchScores {
                let left = searchScores.scores[lhs.id] ?? 0
                let right = searchScores.scores[rhs.id] ?? 0
                if left != right { return left > right }
                return sessionOrderPrecedes(lhs, rhs)
            }
            return sessionSummaryPrecedes(lhs, rhs, order: order)
        }
    }

    /// Sessions that dissolving a group will archive: every archivable or
    /// unconfirmed member, followed by the leader if archivable or unconfirmed.
    public static func dissolveTargets(
        leader: SessionSummary,
        allMembers: [SessionSummary],
        unconfirmed: Set<String>
    ) -> (members: [SessionSummary], includeLeader: Bool, live: [SessionSummary]) {
        let members = allMembers.filter { $0.isArchivable || unconfirmed.contains($0.id) }
        let includeLeader = leader.isArchivable || unconfirmed.contains(leader.id)
        let live = includeLeader ? members + [leader] : members
        return (members, includeLeader, live)
    }
}

/// Persisted open member lists per hub and namespace
/// (mirrors web `hapi.open-session-groups.v1:<scope>`).
/// Member lists start folded by default; only explicit opens are saved.
@MainActor @Observable
public final class SessionGroupOpenStore {
    public private(set) var openLeaderIds: Set<String>

    private let defaults: UserDefaults?
    private let storageKey: String

    public static let keyPrefix = "hapi.open-session-groups.v1:"

    /// Pass `defaults: nil` for in-memory test isolation.
    public init(scope: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.storageKey = Self.keyPrefix + scope
        if let saved = defaults?.stringArray(forKey: self.storageKey) {
            self.openLeaderIds = Set(saved)
        } else {
            self.openLeaderIds = []
        }
    }

    public func isOpen(_ leaderId: String) -> Bool {
        openLeaderIds.contains(leaderId)
    }

    public func setOpen(_ open: Bool, leaderId: String) {
        var next = openLeaderIds
        if open {
            next.insert(leaderId)
        } else {
            next.remove(leaderId)
        }
        guard next != openLeaderIds else { return }
        openLeaderIds = next
        persist()
    }

    /// Migrate open state when a leader session is reopened under a superseding id.
    public func move(from oldLeaderId: String, to newLeaderId: String) {
        guard oldLeaderId != newLeaderId, openLeaderIds.contains(oldLeaderId) else { return }
        var next = openLeaderIds
        next.remove(oldLeaderId)
        next.insert(newLeaderId)
        openLeaderIds = next
        persist()
    }

    private func persist() {
        guard let defaults else { return }
        if openLeaderIds.isEmpty {
            defaults.removeObject(forKey: storageKey)
        } else {
            defaults.set(Array(openLeaderIds).sorted(), forKey: storageKey)
        }
    }
}

/// Group membership expectation sent on group-driven archive requests so a
/// stale client cannot archive a peer that left or a demoted leader.
public enum ArchiveGroupExpectation: Equatable, Sendable {
    /// Expects the session to belong to the given group leader.
    case member(leaderId: String)
    /// Expects the session to be ungrouped / leading its own group (`null` on wire).
    case leader
}

/// Persisted unconfirmed dissolve-archive requests per hub and namespace
/// (mirrors web `hapi.dissolve-unconfirmed.v1:<scope>` in `DissolveGroupDialog.tsx`).
///
/// Preserves the existing `[leaderId: [sessionId]]` storage format so upgrades
/// keep pending cleanup retries intact, while flattening all buckets by session
/// ID on lookup and clearing confirmed IDs from every bucket so leadership
/// takeover or leaving a group cannot strand a retry under an old leader.
@MainActor @Observable
public final class SessionGroupDissolveStore {
    public private(set) var unconfirmedByLeader: [String: Set<String>]

    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private let storageKey: String
    /// In-flight dissolve archive attempts keyed by leader → session → attempt tokens,
    /// so a rejected 409 attempt removes only its own record and preserves sibling
    /// overlapping attempts under the same or another leader.
    @ObservationIgnored private var activeAttempts: [String: [String: Set<UUID>]] = [:]
    /// Persisted or failed cleanup retries keyed by leader → session IDs.
    @ObservationIgnored private var failedRetries: [String: Set<String>] = [:]

    public static let keyPrefix = "hapi.dissolve-unconfirmed.v1:"

    /// Pass `defaults: nil` for in-memory test isolation.
    public init(scope: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.storageKey = Self.keyPrefix + scope
        let loaded = Self.load(from: defaults, key: self.storageKey)
        self.unconfirmedByLeader = loaded
        self.failedRetries = loaded
    }

    public var allUnconfirmedSessionIds: Set<String> {
        var result: Set<String> = []
        for ids in unconfirmedByLeader.values {
            result.formUnion(ids)
        }
        return result
    }

    public func isUnconfirmed(_ sessionId: String) -> Bool {
        unconfirmedByLeader.values.contains { $0.contains(sessionId) }
    }

    public func unconfirmedIds(forLeaderId leaderId: String) -> Set<String> {
        unconfirmedByLeader[leaderId] ?? []
    }

    @discardableResult
    public func markUnconfirmed(sessionId: String, leaderId: String) -> Bool {
        var failed = failedRetries[leaderId] ?? []
        failed.insert(sessionId)
        failedRetries[leaderId] = failed
        var ids = unconfirmedByLeader[leaderId] ?? []
        guard ids.insert(sessionId).inserted else { return false }
        unconfirmedByLeader[leaderId] = ids
        persist()
        return true
    }

    public func beginAttempt(sessionId: String, leaderId: String) -> UUID {
        let token = UUID()
        var bySession = activeAttempts[leaderId] ?? [:]
        var tokens = bySession[sessionId] ?? []
        tokens.insert(token)
        bySession[sessionId] = tokens
        activeAttempts[leaderId] = bySession
        var ids = unconfirmedByLeader[leaderId] ?? []
        if ids.insert(sessionId).inserted {
            unconfirmedByLeader[leaderId] = ids
            persist()
        }
        return token
    }

    public func failAttempt(token: UUID, sessionId: String, leaderId: String) {
        _ = removeActiveAttempt(token: token, sessionId: sessionId, leaderId: leaderId)
        var failed = failedRetries[leaderId] ?? []
        failed.insert(sessionId)
        failedRetries[leaderId] = failed
        var ids = unconfirmedByLeader[leaderId] ?? []
        if ids.insert(sessionId).inserted {
            unconfirmedByLeader[leaderId] = ids
            persist()
        }
    }

    public func rejectAttempt(token: UUID, sessionId: String, leaderId: String) {
        guard removeActiveAttempt(token: token, sessionId: sessionId, leaderId: leaderId) else {
            return
        }
        let stillActive = !(activeAttempts[leaderId]?[sessionId]?.isEmpty ?? true)
        let hasFailedRetry = failedRetries[leaderId]?.contains(sessionId) ?? false
        guard !stillActive && !hasFailedRetry else { return }
        clearUnconfirmed(sessionId: sessionId, leaderId: leaderId)
    }

    @discardableResult
    private func removeActiveAttempt(token: UUID, sessionId: String, leaderId: String) -> Bool {
        guard var bySession = activeAttempts[leaderId],
              var tokens = bySession[sessionId],
              tokens.remove(token) != nil
        else { return false }
        if tokens.isEmpty {
            bySession.removeValue(forKey: sessionId)
        } else {
            bySession[sessionId] = tokens
        }
        if bySession.isEmpty {
            activeAttempts.removeValue(forKey: leaderId)
        } else {
            activeAttempts[leaderId] = bySession
        }
        return true
    }

    public func clearUnconfirmed(sessionId: String, leaderId: String) {
        if var failed = failedRetries[leaderId] {
            failed.remove(sessionId)
            if failed.isEmpty {
                failedRetries.removeValue(forKey: leaderId)
            } else {
                failedRetries[leaderId] = failed
            }
        }
        if var bySession = activeAttempts[leaderId] {
            bySession.removeValue(forKey: sessionId)
            if bySession.isEmpty {
                activeAttempts.removeValue(forKey: leaderId)
            } else {
                activeAttempts[leaderId] = bySession
            }
        }
        guard var ids = unconfirmedByLeader[leaderId], ids.remove(sessionId) != nil else { return }
        if ids.isEmpty {
            unconfirmedByLeader.removeValue(forKey: leaderId)
        } else {
            unconfirmedByLeader[leaderId] = ids
        }
        persist()
    }

    public func clearUnconfirmed(sessionId: String) {
        for (leaderId, var bySession) in activeAttempts {
            if bySession.removeValue(forKey: sessionId) != nil {
                if bySession.isEmpty {
                    activeAttempts.removeValue(forKey: leaderId)
                } else {
                    activeAttempts[leaderId] = bySession
                }
            }
        }
        for (leaderId, var failed) in failedRetries {
            if failed.remove(sessionId) != nil {
                if failed.isEmpty {
                    failedRetries.removeValue(forKey: leaderId)
                } else {
                    failedRetries[leaderId] = failed
                }
            }
        }
        var changed = false
        for (leaderId, var ids) in unconfirmedByLeader {
            if ids.remove(sessionId) != nil {
                changed = true
                if ids.isEmpty {
                    unconfirmedByLeader.removeValue(forKey: leaderId)
                } else {
                    unconfirmedByLeader[leaderId] = ids
                }
            }
        }
        guard changed else { return }
        persist()
    }

    public func moveLeader(from oldLeaderId: String, to newLeaderId: String) {
        guard oldLeaderId != newLeaderId else { return }
        if var bucket = failedRetries.removeValue(forKey: oldLeaderId) {
            if bucket.remove(oldLeaderId) != nil {
                bucket.insert(newLeaderId)
            }
            failedRetries[newLeaderId, default: []].formUnion(bucket)
        }
        for (leaderId, var ids) in failedRetries {
            if ids.remove(oldLeaderId) != nil {
                ids.insert(newLeaderId)
                failedRetries[leaderId] = ids
            }
        }
        if var bySession = activeAttempts.removeValue(forKey: oldLeaderId) {
            if let oldSelf = bySession.removeValue(forKey: oldLeaderId) {
                bySession[newLeaderId, default: []].formUnion(oldSelf)
            }
            var merged = activeAttempts[newLeaderId] ?? [:]
            for (sid, tokens) in bySession {
                merged[sid, default: []].formUnion(tokens)
            }
            activeAttempts[newLeaderId] = merged
        }
        for (leaderId, var bySession) in activeAttempts {
            if let tokens = bySession.removeValue(forKey: oldLeaderId) {
                bySession[newLeaderId, default: []].formUnion(tokens)
                activeAttempts[leaderId] = bySession
            }
        }
        var changed = false
        if var bucket = unconfirmedByLeader.removeValue(forKey: oldLeaderId) {
            if bucket.remove(oldLeaderId) != nil {
                bucket.insert(newLeaderId)
            }
            unconfirmedByLeader[newLeaderId, default: []].formUnion(bucket)
            changed = true
        }
        for (leaderId, var ids) in unconfirmedByLeader {
            if ids.remove(oldLeaderId) != nil {
                ids.insert(newLeaderId)
                unconfirmedByLeader[leaderId] = ids
                changed = true
            }
        }
        guard changed else { return }
        persist()
    }

    private static func load(from defaults: UserDefaults?, key: String) -> [String: Set<String>] {
        guard let data = defaults?.data(forKey: key),
              let raw = try? JSONDecoder().decode([String: [String]].self, from: data)
        else { return [:] }
        var result: [String: Set<String>] = [:]
        for (leaderId, ids) in raw where !ids.isEmpty {
            result[leaderId] = Set(ids)
        }
        return result
    }

    private func persist() {
        guard let defaults else { return }
        if unconfirmedByLeader.isEmpty {
            defaults.removeObject(forKey: storageKey)
        } else {
            let encodable = unconfirmedByLeader.mapValues { Array($0).sorted() }
            if let data = try? JSONEncoder().encode(encodable) {
                defaults.set(data, forKey: storageKey)
            }
        }
    }
}

/// Orchestrates dissolving a session group: archive members first, re-verify
/// with the hub that no member joined/reopened/is starting, then archive the
/// leader (mirrors `web/src/components/DissolveGroupDialog.tsx`).
@MainActor
public enum GroupDissolver {
    public enum Outcome: Equatable, Sendable {
        case nothingToDissolve
        case succeeded
        case membersFailed(failed: Int, total: Int)
        case membershipChanged
        case uncheckedMembers
        case membersRunning(count: Int)
        case leaderFailed(total: Int)
    }

    private enum MemberArchiveResult: Sendable {
        case succeeded
        case membershipChanged
        case failed
    }

    nonisolated private static func isGroupMembershipChanged(_ error: Error) -> Bool {
        guard let apiError = error as? APIError else { return false }
        return apiError.status == 409 && apiError.code == "group-membership-changed"
    }

    public static func dissolve(
        leader: SessionSummary,
        allMembers: [SessionSummary],
        store: SessionGroupDissolveStore,
        archiveSession: @escaping @Sendable (String, ArchiveGroupExpectation) async throws -> Void,
        fetchSessions: @escaping @Sendable () async throws -> [SessionSummary],
        refreshSessions: @escaping @MainActor () async -> Void,
        nowMs: @escaping @MainActor () -> Int = { Int(Date().timeIntervalSince1970 * 1000) }
    ) async -> Outcome {
        let targets = SessionGroups.dissolveTargets(
            leader: leader,
            allMembers: allMembers,
            unconfirmed: store.allUnconfirmedSessionIds
        )
        guard !targets.live.isEmpty else {
            return .nothingToDissolve
        }

        // Members first. A member that could not be stopped may still be
        // working, and its reply reaches the operator through the leader,
        // so the leader keeps running until every member is archived.
        // Recorded per attempt before each request and cleared across all
        // buckets on success, or removing only this attempt on membership mismatch.
        var attemptTokens: [String: UUID] = [:]
        for member in targets.members {
            attemptTokens[member.id] = store.beginAttempt(sessionId: member.id, leaderId: leader.id)
        }

        var failed = 0
        var membershipChanged = false
        if !targets.members.isEmpty {
            let memberIds = targets.members.map(\.id)
            let expectedLeaderId = leader.id
            await withTaskGroup(of: (String, MemberArchiveResult).self) { group in
                for id in memberIds {
                    group.addTask {
                        do {
                            try await archiveSession(id, .member(leaderId: expectedLeaderId))
                            return (id, .succeeded)
                        } catch {
                            if Self.isGroupMembershipChanged(error) {
                                return (id, .membershipChanged)
                            }
                            return (id, .failed)
                        }
                    }
                }
                for await (id, result) in group {
                    switch result {
                    case .succeeded:
                        store.clearUnconfirmed(sessionId: id)
                    case .membershipChanged:
                        if let token = attemptTokens[id] {
                            store.rejectAttempt(token: token, sessionId: id, leaderId: leader.id)
                        }
                        membershipChanged = true
                    case .failed:
                        if let token = attemptTokens[id] {
                            store.failAttempt(token: token, sessionId: id, leaderId: leader.id)
                        }
                        failed += 1
                    }
                }
            }
        }

        await refreshSessions()

        if failed > 0 {
            return .membersFailed(failed: failed, total: targets.members.count)
        }
        if membershipChanged {
            return .membershipChanged
        }
        if !targets.includeLeader {
            return .succeeded
        }

        // Ask the hub again: the leader may have spawned another member
        // since confirmation, an archived member can be reopened from
        // another client, or leadership may have moved.
        let latest: [SessionSummary]
        do {
            latest = try await fetchSessions()
        } catch {
            return .uncheckedMembers
        }

        if let freshLeader = latest.first(where: { $0.id == leader.id }),
           let currentLeader = freshLeader.metadata?.groupLeaderId,
           !currentLeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .membershipChanged
        }

        let now = nowMs()
        let currentUnconfirmed = store.allUnconfirmedSessionIds
        let running = latest.filter { session in
            session.id != leader.id
                && session.metadata?.groupLeaderId == leader.id
                && (session.isArchivable || session.isStarting(nowMs: now) || currentUnconfirmed.contains(session.id))
        }.count
        if running > 0 {
            return .membersRunning(count: running)
        }

        let leaderToken = store.beginAttempt(sessionId: leader.id, leaderId: leader.id)
        do {
            try await archiveSession(leader.id, .leader)
            store.clearUnconfirmed(sessionId: leader.id)
            await refreshSessions()
            return .succeeded
        } catch {
            if Self.isGroupMembershipChanged(error) {
                store.rejectAttempt(token: leaderToken, sessionId: leader.id, leaderId: leader.id)
                await refreshSessions()
                return .membershipChanged
            }
            store.failAttempt(token: leaderToken, sessionId: leader.id, leaderId: leader.id)
            await refreshSessions()
            return .leaderFailed(total: targets.live.count)
        }
    }
}
