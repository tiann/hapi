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

    private struct AttemptRecord: Codable, Equatable {
        var leaderId: String
        var sessionId: String
    }

    private struct PendingAttemptRecord: Codable, Equatable {
        var leaderId: String
        var sessionId: String
        var launchId: String
    }

    /// Retry records present for a session when an archive request starts so
    /// a delayed success clears only those records (and its own attempt)
    /// without erasing retries created later after an in-place reopen.
    public struct CleanupSnapshot: Equatable, Sendable {
        fileprivate let sessionId: String
        fileprivate let failedTokens: Set<UUID>
        fileprivate let abandonedPendingTokens: Set<UUID>
        fileprivate let hadLegacyEntry: Bool
    }

    private static let currentLaunchId = UUID().uuidString
    private static var sharedStores: [String: SessionGroupDissolveStore] = [:]

    /// Returns the shared live store for `scope` on `.standard` defaults so
    /// switching hubs and returning reuses the same live attempts and never
    /// lets a replaced model overwrite newer persisted retries.
    public static func shared(scope: String) -> SessionGroupDissolveStore {
        if let existing = sharedStores[scope] {
            return existing
        }
        let store = SessionGroupDissolveStore(scope: scope, defaults: .standard)
        sharedStores[scope] = store
        return store
    }

    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private let storageKey: String
    @ObservationIgnored private let attemptsStorageKey: String
    @ObservationIgnored private let pendingStorageKey: String
    /// Pre-upgrade `[leaderId: [sessionId]]` entries still stored under `storageKey`.
    @ObservationIgnored private var legacyUnconfirmed: [String: Set<String>] = [:]
    /// In-flight dissolve archive attempts owned by this store instance.
    @ObservationIgnored private var activeAttempts: [UUID: AttemptRecord] = [:]
    /// Persisted in-flight dissolve attempts tagged by process launch ID so a
    /// crash mid-dissolve survives restart while live requests stay protected.
    @ObservationIgnored private var persistedPending: [UUID: PendingAttemptRecord] = [:]
    /// Persisted or failed cleanup retries keyed by stable attempt token so
    /// delayed archive successes and separate store instances never erase
    /// retries recorded later.
    @ObservationIgnored private var failedRetries: [UUID: AttemptRecord] = [:]

    public static let keyPrefix = "hapi.dissolve-unconfirmed.v1:"

    /// Pass `defaults: nil` for in-memory test isolation.
    public init(scope: String, defaults: UserDefaults? = .standard) {
        self.defaults = defaults
        self.storageKey = Self.keyPrefix + scope
        self.attemptsStorageKey = Self.keyPrefix + scope + ":attempts"
        self.pendingStorageKey = Self.keyPrefix + scope + ":pending"
        self.unconfirmedByLeader = [:]
        self.legacyUnconfirmed = Self.loadLegacy(from: defaults, key: self.storageKey)
        self.failedRetries = Self.loadAttempts(from: defaults, key: self.attemptsStorageKey)
        self.persistedPending = Self.loadPending(from: defaults, key: self.pendingStorageKey)
        rebuildUnconfirmedByLeader()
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

    /// Captures all failed retries (and any pending attempts left behind by a
    /// prior crashed launch) currently present for `sessionId` when an archive
    /// request starts, intentionally excluding live in-flight attempts from
    /// this process.
    public func captureSnapshot(sessionId: String) -> CleanupSnapshot {
        syncFromDefaults()
        var failedTokens: Set<UUID> = []
        for (token, record) in failedRetries where record.sessionId == sessionId {
            failedTokens.insert(token)
        }
        var abandonedPendingTokens: Set<UUID> = []
        for (token, record) in persistedPending
            where record.sessionId == sessionId && record.launchId != Self.currentLaunchId
        {
            abandonedPendingTokens.insert(token)
        }
        let hadLegacyEntry = legacyUnconfirmed.values.contains { $0.contains(sessionId) }
        return CleanupSnapshot(
            sessionId: sessionId,
            failedTokens: failedTokens,
            abandonedPendingTokens: abandonedPendingTokens,
            hadLegacyEntry: hadLegacyEntry
        )
    }

    @discardableResult
    public func markUnconfirmed(sessionId: String, leaderId: String) -> Bool {
        syncFromDefaults()
        let wasPresent = unconfirmedByLeader[leaderId]?.contains(sessionId) ?? false
        let token = UUID()
        let record = AttemptRecord(leaderId: leaderId, sessionId: sessionId)
        mutatePersistedAttempts { persisted in
            persisted[token] = record
        }
        rebuildUnconfirmedByLeader()
        return !wasPresent
    }

    public func beginAttempt(sessionId: String, leaderId: String) -> UUID {
        let token = UUID()
        let record = AttemptRecord(leaderId: leaderId, sessionId: sessionId)
        activeAttempts[token] = record
        mutatePersistedPending { pending in
            pending[token] = PendingAttemptRecord(
                leaderId: leaderId,
                sessionId: sessionId,
                launchId: Self.currentLaunchId
            )
        }
        rebuildUnconfirmedByLeader()
        return token
    }

    /// Completes an archive attempt on success, clearing only its own token and
    /// the failed/abandoned retries captured when the request started.
    public func completeAttempt(token: UUID, snapshot: CleanupSnapshot) {
        activeAttempts.removeValue(forKey: token)
        var pendingToRemove = snapshot.abandonedPendingTokens
        pendingToRemove.insert(token)
        mutatePersistedPending { pending in
            for target in pendingToRemove {
                pending.removeValue(forKey: target)
            }
        }
        var failedToRemove = snapshot.failedTokens
        failedToRemove.insert(token)
        mutatePersistedAttempts { persisted in
            for target in failedToRemove {
                persisted.removeValue(forKey: target)
            }
        }
        if snapshot.hadLegacyEntry {
            mutateLegacyUnconfirmed { legacy in
                Self.stripSessionId(snapshot.sessionId, from: &legacy)
            }
        }
        rebuildUnconfirmedByLeader()
    }

    /// Clears only the failed/abandoned retries captured when a standalone archive request started.
    public func clearCaptured(_ snapshot: CleanupSnapshot) {
        guard !snapshot.failedTokens.isEmpty || !snapshot.abandonedPendingTokens.isEmpty || snapshot.hadLegacyEntry else {
            return
        }
        if !snapshot.failedTokens.isEmpty {
            mutatePersistedAttempts { persisted in
                for capturedToken in snapshot.failedTokens {
                    persisted.removeValue(forKey: capturedToken)
                }
            }
        }
        if !snapshot.abandonedPendingTokens.isEmpty {
            mutatePersistedPending { pending in
                for capturedToken in snapshot.abandonedPendingTokens {
                    pending.removeValue(forKey: capturedToken)
                }
            }
        }
        if snapshot.hadLegacyEntry {
            mutateLegacyUnconfirmed { legacy in
                Self.stripSessionId(snapshot.sessionId, from: &legacy)
            }
        }
        rebuildUnconfirmedByLeader()
    }

    public func failAttempt(token: UUID) {
        guard let record = activeAttempts.removeValue(forKey: token) else { return }
        mutatePersistedAttempts { persisted in
            persisted[token] = record
        }
        mutatePersistedPending { pending in
            pending.removeValue(forKey: token)
        }
        rebuildUnconfirmedByLeader()
    }

    public func rejectAttempt(token: UUID) {
        guard activeAttempts.removeValue(forKey: token) != nil else { return }
        mutatePersistedPending { pending in
            pending.removeValue(forKey: token)
        }
        rebuildUnconfirmedByLeader()
    }

    public func clearUnconfirmed(sessionId: String, leaderId: String) {
        activeAttempts = activeAttempts.filter {
            !($0.value.leaderId == leaderId && $0.value.sessionId == sessionId)
        }
        mutatePersistedPending { pending in
            pending = pending.filter {
                !($0.value.leaderId == leaderId && $0.value.sessionId == sessionId)
            }
        }
        mutatePersistedAttempts { persisted in
            persisted = persisted.filter {
                !($0.value.leaderId == leaderId && $0.value.sessionId == sessionId)
            }
        }
        mutateLegacyUnconfirmed { legacy in
            if var ids = legacy[leaderId] {
                ids.remove(sessionId)
                if ids.isEmpty {
                    legacy.removeValue(forKey: leaderId)
                } else {
                    legacy[leaderId] = ids
                }
            }
        }
        rebuildUnconfirmedByLeader()
    }

    public func clearUnconfirmed(sessionId: String) {
        activeAttempts = activeAttempts.filter { $0.value.sessionId != sessionId }
        mutatePersistedPending { pending in
            pending = pending.filter { $0.value.sessionId != sessionId }
        }
        mutatePersistedAttempts { persisted in
            persisted = persisted.filter { $0.value.sessionId != sessionId }
        }
        mutateLegacyUnconfirmed { legacy in
            Self.stripSessionId(sessionId, from: &legacy)
        }
        rebuildUnconfirmedByLeader()
    }

    public func moveLeader(from oldLeaderId: String, to newLeaderId: String) {
        guard oldLeaderId != newLeaderId else { return }
        mutatePersistedAttempts { persisted in
            for token in Array(persisted.keys) {
                if var record = persisted[token] {
                    var updated = false
                    if record.leaderId == oldLeaderId {
                        record.leaderId = newLeaderId
                        updated = true
                    }
                    if record.sessionId == oldLeaderId {
                        record.sessionId = newLeaderId
                        updated = true
                    }
                    if updated {
                        persisted[token] = record
                    }
                }
            }
        }
        mutatePersistedPending { pending in
            for token in Array(pending.keys) {
                if var record = pending[token] {
                    var updated = false
                    if record.leaderId == oldLeaderId {
                        record.leaderId = newLeaderId
                        updated = true
                    }
                    if record.sessionId == oldLeaderId {
                        record.sessionId = newLeaderId
                        updated = true
                    }
                    if updated {
                        pending[token] = record
                    }
                }
            }
        }
        mutateLegacyUnconfirmed { legacy in
            if var bucket = legacy.removeValue(forKey: oldLeaderId) {
                if bucket.remove(oldLeaderId) != nil {
                    bucket.insert(newLeaderId)
                }
                legacy[newLeaderId, default: []].formUnion(bucket)
            }
            for (leaderId, var ids) in legacy {
                if ids.remove(oldLeaderId) != nil {
                    ids.insert(newLeaderId)
                    legacy[leaderId] = ids
                }
            }
        }
        for token in Array(activeAttempts.keys) {
            if var record = activeAttempts[token] {
                var updated = false
                if record.leaderId == oldLeaderId {
                    record.leaderId = newLeaderId
                    updated = true
                }
                if record.sessionId == oldLeaderId {
                    record.sessionId = newLeaderId
                    updated = true
                }
                if updated {
                    activeAttempts[token] = record
                }
            }
        }
        rebuildUnconfirmedByLeader()
    }

    private func syncFromDefaults() {
        guard let defaults else { return }
        legacyUnconfirmed = Self.loadLegacy(from: defaults, key: storageKey)
        failedRetries = Self.loadAttempts(from: defaults, key: attemptsStorageKey)
        persistedPending = Self.loadPending(from: defaults, key: pendingStorageKey)
    }

    private func mutatePersistedAttempts(_ body: (inout [UUID: AttemptRecord]) -> Void) {
        if let defaults {
            var disk = Self.loadAttempts(from: defaults, key: attemptsStorageKey)
            let before = disk
            body(&disk)
            failedRetries = disk
            if disk != before {
                Self.saveAttempts(disk, to: defaults, key: attemptsStorageKey)
            }
        } else {
            body(&failedRetries)
        }
    }

    private func mutatePersistedPending(_ body: (inout [UUID: PendingAttemptRecord]) -> Void) {
        if let defaults {
            var disk = Self.loadPending(from: defaults, key: pendingStorageKey)
            let before = disk
            body(&disk)
            persistedPending = disk
            if disk != before {
                Self.savePending(disk, to: defaults, key: pendingStorageKey)
            }
        } else {
            body(&persistedPending)
        }
    }

    private func mutateLegacyUnconfirmed(_ body: (inout [String: Set<String>]) -> Void) {
        if let defaults {
            var disk = Self.loadLegacy(from: defaults, key: storageKey)
            let before = disk
            body(&disk)
            legacyUnconfirmed = disk
            if disk != before {
                Self.saveLegacy(disk, to: defaults, key: storageKey)
            }
        } else {
            body(&legacyUnconfirmed)
        }
    }

    private static func stripSessionId(_ sessionId: String, from legacy: inout [String: Set<String>]) {
        for (leaderId, var ids) in legacy {
            if ids.remove(sessionId) != nil {
                if ids.isEmpty {
                    legacy.removeValue(forKey: leaderId)
                } else {
                    legacy[leaderId] = ids
                }
            }
        }
    }

    private func rebuildUnconfirmedByLeader() {
        var next = legacyUnconfirmed
        for record in failedRetries.values {
            next[record.leaderId, default: []].insert(record.sessionId)
        }
        for record in persistedPending.values {
            next[record.leaderId, default: []].insert(record.sessionId)
        }
        for record in activeAttempts.values {
            next[record.leaderId, default: []].insert(record.sessionId)
        }
        guard next != unconfirmedByLeader else { return }
        unconfirmedByLeader = next
    }

    private static func loadLegacy(from defaults: UserDefaults?, key: String) -> [String: Set<String>] {
        guard let data = defaults?.data(forKey: key),
              let raw = try? JSONDecoder().decode([String: [String]].self, from: data)
        else { return [:] }
        var result: [String: Set<String>] = [:]
        for (leaderId, ids) in raw where !ids.isEmpty {
            result[leaderId] = Set(ids)
        }
        return result
    }

    private static func saveLegacy(_ legacy: [String: Set<String>], to defaults: UserDefaults, key: String) {
        if legacy.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            let encodable = legacy.mapValues { Array($0).sorted() }
            if let data = try? JSONEncoder().encode(encodable) {
                defaults.set(data, forKey: key)
            }
        }
    }

    private static func loadAttempts(from defaults: UserDefaults?, key: String) -> [UUID: AttemptRecord] {
        guard let data = defaults?.data(forKey: key),
              let raw = try? JSONDecoder().decode([String: AttemptRecord].self, from: data)
        else { return [:] }
        var result: [UUID: AttemptRecord] = [:]
        for (rawToken, record) in raw {
            if let token = UUID(uuidString: rawToken) {
                result[token] = record
            }
        }
        return result
    }

    private static func saveAttempts(_ attempts: [UUID: AttemptRecord], to defaults: UserDefaults, key: String) {
        if attempts.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            let encodable = Dictionary(uniqueKeysWithValues: attempts.map { ($0.key.uuidString, $0.value) })
            if let data = try? JSONEncoder().encode(encodable) {
                defaults.set(data, forKey: key)
            }
        }
    }

    private static func loadPending(from defaults: UserDefaults?, key: String) -> [UUID: PendingAttemptRecord] {
        guard let data = defaults?.data(forKey: key),
              let raw = try? JSONDecoder().decode([String: PendingAttemptRecord].self, from: data)
        else { return [:] }
        var result: [UUID: PendingAttemptRecord] = [:]
        for (rawToken, record) in raw {
            if let token = UUID(uuidString: rawToken) {
                result[token] = record
            }
        }
        return result
    }

    private static func savePending(_ pending: [UUID: PendingAttemptRecord], to defaults: UserDefaults, key: String) {
        if pending.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            let encodable = Dictionary(uniqueKeysWithValues: pending.map { ($0.key.uuidString, $0.value) })
            if let data = try? JSONEncoder().encode(encodable) {
                defaults.set(data, forKey: key)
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
        // Snapshot pre-existing retries and record a per-attempt token before
        // each request so a delayed success clears only those retries and its
        // own attempt without erasing retries created after an in-place reopen,
        // while a 409 removes only this attempt's token.
        var memberAttempts: [String: (token: UUID, snapshot: SessionGroupDissolveStore.CleanupSnapshot)] = [:]
        for member in targets.members {
            let snapshot = store.captureSnapshot(sessionId: member.id)
            let token = store.beginAttempt(sessionId: member.id, leaderId: leader.id)
            memberAttempts[member.id] = (token: token, snapshot: snapshot)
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
                        if let attempt = memberAttempts[id] {
                            store.completeAttempt(token: attempt.token, snapshot: attempt.snapshot)
                        }
                    case .membershipChanged:
                        if let attempt = memberAttempts[id] {
                            store.rejectAttempt(token: attempt.token)
                        }
                        membershipChanged = true
                    case .failed:
                        if let attempt = memberAttempts[id] {
                            store.failAttempt(token: attempt.token)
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

        let leaderSnapshot = store.captureSnapshot(sessionId: leader.id)
        let leaderToken = store.beginAttempt(sessionId: leader.id, leaderId: leader.id)
        do {
            try await archiveSession(leader.id, .leader)
            store.completeAttempt(token: leaderToken, snapshot: leaderSnapshot)
            await refreshSessions()
            return .succeeded
        } catch {
            if Self.isGroupMembershipChanged(error) {
                store.rejectAttempt(token: leaderToken)
                await refreshSessions()
                return .membershipChanged
            }
            store.failAttempt(token: leaderToken)
            await refreshSessions()
            return .leaderFailed(total: targets.live.count)
        }
    }
}
