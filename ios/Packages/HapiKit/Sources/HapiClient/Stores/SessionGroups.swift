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
        unconfirmed: Set<String>,
        confirmedIds: Set<String>? = nil
    ) -> (members: [SessionSummary], includeLeader: Bool, live: [SessionSummary]) {
        func isTarget(_ session: SessionSummary) -> Bool {
            (session.isArchivable || unconfirmed.contains(session.id))
                && confirmedIds?.contains(session.id) != false
        }
        let members = allMembers.filter(isTarget)
        let includeLeader = isTarget(leader)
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

/// Persisted unconfirmed dissolve-archive requests per hub and namespace
/// (mirrors web `hapi.dissolve-unconfirmed.v1:<scope>` in `DissolveGroupButton.tsx`).
///
/// A runner-owned session can read as inactive and archived before its runner
/// confirmed cleanup, so the list alone cannot tell that the request still has
/// to be retried. Keeping this per hub + namespace ensures a reload does not
/// lose the retry.
@MainActor @Observable
public final class SessionGroupDissolveStore {
    public private(set) var unconfirmedByLeader: [String: Set<String>]

    private let defaults: UserDefaults?
    private let storageKey: String

    public static let keyPrefix = "hapi.dissolve-unconfirmed.v1:"

    /// Pass `defaults: nil` for in-memory test isolation.
    public init(scope: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.storageKey = Self.keyPrefix + scope
        self.unconfirmedByLeader = Self.load(from: defaults, key: self.storageKey)
    }

    public func unconfirmedIds(forLeaderId leaderId: String) -> Set<String> {
        unconfirmedByLeader[leaderId] ?? []
    }

    public func markUnconfirmed(sessionId: String, leaderId: String) {
        var ids = unconfirmedByLeader[leaderId] ?? []
        guard ids.insert(sessionId).inserted else { return }
        unconfirmedByLeader[leaderId] = ids
        persist()
    }

    public func clearUnconfirmed(sessionId: String, leaderId: String) {
        guard var ids = unconfirmedByLeader[leaderId], ids.remove(sessionId) != nil else { return }
        if ids.isEmpty {
            unconfirmedByLeader.removeValue(forKey: leaderId)
        } else {
            unconfirmedByLeader[leaderId] = ids
        }
        persist()
    }

    public func moveLeader(from oldLeaderId: String, to newLeaderId: String) {
        guard oldLeaderId != newLeaderId, var ids = unconfirmedByLeader.removeValue(forKey: oldLeaderId) else {
            return
        }
        if ids.remove(oldLeaderId) != nil {
            ids.insert(newLeaderId)
        }
        unconfirmedByLeader[newLeaderId, default: []].formUnion(ids)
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
/// leader (mirrors `web/src/components/DissolveGroupButton.tsx`).
@MainActor
public enum GroupDissolver {
    public enum Outcome: Equatable, Sendable {
        case nothingToDissolve
        case succeeded
        case membersFailed(failed: Int, total: Int)
        case uncheckedMembers
        case membersRunning(count: Int)
        case leaderFailed(total: Int)
    }

    public static func dissolve(
        leader: SessionSummary,
        allMembers: [SessionSummary],
        confirmedIds: Set<String>? = nil,
        store: SessionGroupDissolveStore,
        archiveSession: @escaping @Sendable (_ id: String, _ groupLeaderId: String?) async throws -> Void,
        fetchSessions: @escaping @Sendable () async throws -> [SessionSummary],
        refreshSessions: @escaping @MainActor () async -> Void,
        nowMs: @escaping @MainActor () -> Int = { Int(Date().timeIntervalSince1970 * 1000) }
    ) async -> Outcome {
        let unconfirmed = store.unconfirmedIds(forLeaderId: leader.id)
        let targets = SessionGroups.dissolveTargets(
            leader: leader,
            allMembers: allMembers,
            unconfirmed: unconfirmed,
            confirmedIds: confirmedIds
        )
        guard !targets.live.isEmpty else {
            return .nothingToDissolve
        }

        // Members first. A member that could not be stopped may still be
        // working, and its reply reaches the operator through the leader,
        // so the leader keeps running until every member is archived.
        // Recorded before each request and cleared only by its success.
        for member in targets.members {
            store.markUnconfirmed(sessionId: member.id, leaderId: leader.id)
        }

        var failed = 0
        if !targets.members.isEmpty {
            let memberIds = targets.members.map(\.id)
            let leaderId = leader.id
            await withTaskGroup(of: (String, Bool).self) { group in
                for id in memberIds {
                    group.addTask {
                        do {
                            try await archiveSession(id, leaderId)
                            return (id, true)
                        } catch let error as APIError where error.code == "group_changed" {
                            // It left the group, so there is nothing to archive here.
                            return (id, true)
                        } catch {
                            return (id, false)
                        }
                    }
                }
                for await (id, succeeded) in group {
                    if succeeded {
                        store.clearUnconfirmed(sessionId: id, leaderId: leader.id)
                    } else {
                        failed += 1
                    }
                }
            }
        }

        await refreshSessions()

        if failed > 0 {
            return .membersFailed(failed: failed, total: targets.members.count)
        }
        if !targets.includeLeader {
            return .succeeded
        }

        // Ask the hub again: the leader may have spawned another member
        // since confirmation, and an archived member can be reopened from
        // another client under the same id.
        let latest: [SessionSummary]
        do {
            latest = try await fetchSessions()
        } catch {
            return .uncheckedMembers
        }

        let now = nowMs()
        let running = latest.filter { session in
            session.id != leader.id
                && session.metadata?.groupLeaderId == leader.id
                && (session.isArchivable || session.isStarting(nowMs: now))
        }.count
        if running > 0 {
            return .membersRunning(count: running)
        }

        store.markUnconfirmed(sessionId: leader.id, leaderId: leader.id)
        do {
            try await archiveSession(leader.id, nil)
            store.clearUnconfirmed(sessionId: leader.id, leaderId: leader.id)
            await refreshSessions()
            return .succeeded
        } catch let error as APIError where error.code == "group_changed" {
            // It was moved into another group, which this dissolve does not cover.
            store.clearUnconfirmed(sessionId: leader.id, leaderId: leader.id)
            await refreshSessions()
            return .succeeded
        } catch {
            // Refused before it started, so this request leaves nothing to retry.
            if (error as? APIError)?.code == "group_members_running", !unconfirmed.contains(leader.id) {
                store.clearUnconfirmed(sessionId: leader.id, leaderId: leader.id)
            }
            await refreshSessions()
            return .leaderFailed(total: targets.live.count)
        }
    }
}
