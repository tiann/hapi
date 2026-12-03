import Foundation
import HapiProtocol

/// Local CLI session discovery & import endpoints (`claude`, `codex`, `cursor`,
/// `opencode`, `pi`).
extension APIClient {
    /// `GET /api/<source>/sessions?machineId=...&cwd=...`
    public func listLocalSessions(
        source: LocalSessionSource,
        machineId: String? = nil,
        cwd: String? = nil
    ) async throws -> LocalSessionsListResponse {
        var query: [URLQueryItem] = []
        if let machineId, !machineId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query.append(URLQueryItem(name: "machineId", value: machineId))
        }
        if let cwd, !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query.append(URLQueryItem(name: "cwd", value: cwd))
        }
        return try await request(.get, source.listPath, query: query)
    }

    /// `POST /api/<source>/import-sessions` (or `/api/codex/sync-session` for Codex).
    public func importLocalSessions(
        source: LocalSessionSource,
        sessionIds: [String],
        machineId: String? = nil,
        cwd: String? = nil
    ) async throws -> LocalSessionImportResponse {
        struct ImportBody: Encodable {
            let sessionIds: [String]
            let machineId: String?
            let cwd: String?
        }
        return try await request(
            .post,
            source.importPath,
            body: ImportBody(sessionIds: sessionIds, machineId: machineId, cwd: cwd)
        )
    }
}
