import Foundation

/// CLI history sources exposed by the Hub's local-session import endpoints.
public enum LocalSessionSource: String, CaseIterable, Identifiable, Codable, Sendable {
    case claude
    case codex
    case cursor
    case opencode
    case pi

    public var id: String { rawValue }

    /// REST route prefix under `/api` (e.g. `claude` → `/api/claude/sessions`).
    public var routeBase: String { rawValue }

    public var displayName: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .cursor: "Cursor"
        case .opencode: "OpenCode"
        case .pi: "Pi"
        }
    }

    /// Codex uses `/api/codex/sync-session`; all other sources use
    /// `/api/<source>/import-sessions`.
    public var importPath: String {
        switch self {
        case .codex: "/api/codex/sync-session"
        default: "/api/\(routeBase)/import-sessions"
        }
    }

    public var listPath: String {
        "/api/\(routeBase)/sessions"
    }
}

/// Summary row returned by `GET /api/<source>/sessions`.
public struct LocalSessionSummaryItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let lastUserMessage: String?
    public let cwd: String?
    public let modifiedAt: Double
    public let messageCount: Int?
    public let hapiSessionId: String?
    public let model: String?

    public init(
        id: String,
        title: String,
        lastUserMessage: String? = nil,
        cwd: String? = nil,
        modifiedAt: Double,
        messageCount: Int? = nil,
        hapiSessionId: String? = nil,
        model: String? = nil
    ) {
        self.id = id
        self.title = title
        self.lastUserMessage = lastUserMessage
        self.cwd = cwd
        self.modifiedAt = modifiedAt
        self.messageCount = messageCount
        self.hapiSessionId = hapiSessionId
        self.model = model
    }

    public var modifiedDate: Date {
        let seconds = modifiedAt > 10_000_000_000 ? modifiedAt / 1_000.0 : modifiedAt
        return Date(timeIntervalSince1970: seconds)
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let msg = lastUserMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
            return msg
        }
        return String(id.prefix(12))
    }

    public var directoryName: String? {
        guard let cwd, !cwd.isEmpty else { return nil }
        return cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? cwd
    }
}

/// Response body of `GET /api/<source>/sessions`.
public struct LocalSessionsListResponse: Codable, Equatable, Sendable {
    public let success: Bool
    public let sessions: [LocalSessionSummaryItem]?
    public let machineId: String?
    public let error: String?

    public init(
        success: Bool,
        sessions: [LocalSessionSummaryItem]? = nil,
        machineId: String? = nil,
        error: String? = nil
    ) {
        self.success = success
        self.sessions = sessions
        self.machineId = machineId
        self.error = error
    }
}

/// Per-session item inside `POST /api/<source>/import-sessions`.
public struct LocalSessionImportItemResult: Codable, Equatable, Sendable {
    public struct ErrorDetail: Codable, Equatable, Sendable {
        public let code: String?
        public let message: String

        public init(code: String? = nil, message: String) {
            self.code = code
            self.message = message
        }
    }

    public let sessionId: String?
    public let hapiSessionId: String?
    public let action: String?
    public let appended: Int?
    public let error: ErrorDetail?

    public init(
        sessionId: String? = nil,
        hapiSessionId: String? = nil,
        action: String? = nil,
        appended: Int? = nil,
        error: ErrorDetail? = nil
    ) {
        self.sessionId = sessionId
        self.hapiSessionId = hapiSessionId
        self.action = action
        self.appended = appended
        self.error = error
    }
}

/// Unified response covering both `/api/<source>/import-sessions` (`results`)
/// and `/api/codex/sync-session` (`hapiSessionIds`).
public struct LocalSessionImportResponse: Codable, Equatable, Sendable {
    public let success: Bool
    public let results: [LocalSessionImportItemResult]?
    public let hapiSessionIds: [String]?
    public let message: String?
    public let error: String?
    public let machineId: String?

    public init(
        success: Bool,
        results: [LocalSessionImportItemResult]? = nil,
        hapiSessionIds: [String]? = nil,
        message: String? = nil,
        error: String? = nil,
        machineId: String? = nil
    ) {
        self.success = success
        self.results = results
        self.hapiSessionIds = hapiSessionIds
        self.message = message
        self.error = error
        self.machineId = machineId
    }

    /// First imported HAPI session ID across either wire shape.
    public var firstImportedSessionId: String? {
        if let id = results?.compactMap(\.hapiSessionId).first(where: { !$0.isEmpty }) {
            return id
        }
        return hapiSessionIds?.first(where: { !$0.isEmpty })
    }

    /// First actionable error message across either wire shape.
    public var firstErrorMessage: String? {
        if let error, !error.isEmpty { return error }
        return results?.compactMap { $0.error?.message }.first(where: { !$0.isEmpty })
    }
}
