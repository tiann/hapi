import Foundation

// MARK: - Content Search (`GET /api/sessions/content-search` & `/:id/content-search`)

public struct SessionContentMatch: Codable, Equatable, Identifiable, Sendable {
    public let messageId: String
    public let role: String
    public let seq: Int
    public let createdAt: Int
    public let snippet: String
    public let truncated: Bool

    public var id: String { messageId }

    public init(
        messageId: String,
        role: String,
        seq: Int,
        createdAt: Int,
        snippet: String,
        truncated: Bool
    ) {
        self.messageId = messageId
        self.role = role
        self.seq = seq
        self.createdAt = createdAt
        self.snippet = snippet
        self.truncated = truncated
    }
}

public struct SessionContentSearchHit: Codable, Equatable, Identifiable, Sendable {
    public let session: SessionSummary
    public let match: SessionContentMatch

    public var id: String { "\(session.id):\(match.messageId)" }

    public init(session: SessionSummary, match: SessionContentMatch) {
        self.session = session
        self.match = match
    }
}

public struct SessionsContentSearchResponse: Codable, Equatable, Sendable {
    public let results: [SessionContentSearchHit]
    public let hasPotentiallyIncompleteResults: Bool

    public init(results: [SessionContentSearchHit], hasPotentiallyIncompleteResults: Bool = false) {
        self.results = results
        self.hasPotentiallyIncompleteResults = hasPotentiallyIncompleteResults
    }
}

public struct SessionContentMatchesResponse: Codable, Equatable, Sendable {
    public let matches: [SessionContentMatch]
    public let total: Int
    public let hasPotentiallyIncompleteResults: Bool

    public init(matches: [SessionContentMatch], total: Int, hasPotentiallyIncompleteResults: Bool = false) {
        self.matches = matches
        self.total = total
        self.hasPotentiallyIncompleteResults = hasPotentiallyIncompleteResults
    }
}

// MARK: - External Refs & PR Chip (`GET /api/sessions/:id/external-refs`)

public struct ExternalRef: Codable, Equatable, Identifiable, Sendable {
    public let kind: String
    public let repo: String
    public let number: Int
    public let url: String
    public let role: String
    public let source: String?
    public let linkedAt: Int?
    public let openState: String?
    public let checks: String?
    public let merge: String?
    public let statusCheckedAt: Int?
    public let estateCode: String?

    public var id: String { "\(kind):\(repo)#\(number)" }

    public init(
        kind: String = "github_pr",
        repo: String,
        number: Int,
        url: String,
        role: String = "primary",
        source: String? = nil,
        linkedAt: Int? = nil,
        openState: String? = nil,
        checks: String? = nil,
        merge: String? = nil,
        statusCheckedAt: Int? = nil,
        estateCode: String? = nil
    ) {
        self.kind = kind
        self.repo = repo
        self.number = number
        self.url = url
        self.role = role
        self.source = source
        self.linkedAt = linkedAt
        self.openState = openState
        self.checks = checks
        self.merge = merge
        self.statusCheckedAt = statusCheckedAt
        self.estateCode = estateCode
    }
}

public struct SessionExternalRefsResponse: Codable, Equatable, Sendable {
    public let externalRefs: [ExternalRef]

    public init(externalRefs: [ExternalRef]) {
        self.externalRefs = externalRefs
    }
}

/// Presentation tone matching `shared/src/prChipDisplay.ts`.
public enum PrChipTone: String, Equatable, Sendable {
    case ok
    case pending
    case needsWork = "needs_work"
    case merged
    case muted
    case unknown
}

/// Resolved GitHub PR chip metadata for display above the chat composer.
public struct PrChipDisplay: Equatable, Sendable {
    public let repo: String
    public let number: Int
    public let url: String
    public let label: String?
    public let tone: PrChipTone
    public let stale: Bool

    public init(
        repo: String,
        number: Int,
        url: String,
        label: String?,
        tone: PrChipTone,
        stale: Bool
    ) {
        self.repo = repo
        self.number = number
        self.url = url
        self.label = label
        self.tone = tone
        self.stale = stale
    }

    public static let defaultStaleMs = 2 * 60 * 60 * 1_000

    /// Pick the primary GitHub PR ref (or first GitHub PR ref if none marked primary).
    public static func primary(
        from refs: [ExternalRef],
        staleMs: Int = defaultStaleMs,
        nowMs: Int = Int(Date().timeIntervalSince1970 * 1_000)
    ) -> PrChipDisplay? {
        let prs = refs.filter { $0.kind == "github_pr" }
        guard let chosen = prs.first(where: { $0.role == "primary" }) ?? prs.first else {
            return nil
        }
        return resolve(from: chosen, staleMs: staleMs, nowMs: nowMs)
    }

    /// Resolve display tone & label from a cached forge snapshot (`prChipDisplay.ts` parity).
    public static func resolve(
        from ref: ExternalRef,
        staleMs: Int = defaultStaleMs,
        nowMs: Int = Int(Date().timeIntervalSince1970 * 1_000)
    ) -> PrChipDisplay {
        let hasSnapshot = ref.openState != nil || ref.checks != nil || ref.merge != nil || ref.estateCode != nil
        let stale: Bool
        if hasSnapshot {
            if let checkedAt = ref.statusCheckedAt {
                stale = (nowMs - checkedAt) > staleMs
            } else {
                stale = true
            }
        } else {
            stale = false
        }

        let resolved = resolveForge(ref)
        if !hasSnapshot {
            return PrChipDisplay(repo: ref.repo, number: ref.number, url: ref.url, label: nil, tone: .muted, stale: false)
        }
        if stale {
            return PrChipDisplay(repo: ref.repo, number: ref.number, url: ref.url, label: resolved?.label, tone: .unknown, stale: true)
        }
        return PrChipDisplay(
            repo: ref.repo,
            number: ref.number,
            url: ref.url,
            label: resolved?.label,
            tone: resolved?.tone ?? .muted,
            stale: false
        )
    }

    private static func resolveForge(_ ref: ExternalRef) -> (tone: PrChipTone, label: String)? {
        // Terminal states first: merged/closed/draft take precedence over stale checks/merge flags.
        switch ref.openState {
        case "merged": return (.merged, "merged")
        case "closed": return (.muted, "closed")
        case "draft": return (.muted, "draft")
        default: break
        }
        if ref.checks == "fail" { return (.needsWork, "checks failed") }
        if ref.merge == "conflicting" { return (.needsWork, "conflicts") }
        if ref.merge == "blocked" { return (.needsWork, "merge blocked") }
        if ref.checks == "pending" { return (.pending, "checks running") }
        if ref.merge == "unstable" { return (.pending, "unstable") }
        if ref.merge == "behind" { return (.pending, "behind base") }
        if ref.merge == "clean" && ref.checks == "pass" { return (.ok, "ready to merge") }
        if ref.merge == "clean" { return (.ok, "mergeable") }
        if ref.checks == "pass" { return (.ok, "checks passed") }
        if ref.openState == "open" { return (.ok, "open") }
        return nil
    }
}
