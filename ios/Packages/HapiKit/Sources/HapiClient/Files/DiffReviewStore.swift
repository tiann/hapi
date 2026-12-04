import Foundation
import Observation

/// Line side/kind of a diff review comment.
public enum DiffReviewLineKind: String, Codable, Equatable, Sendable {
    case addition
    case deletion
    case context
}

/// A single inline review comment attached to a diff line in a session.
public struct DiffReviewComment: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let path: String
    public let staged: Bool
    /// 1-based line number (`newNumber` for additions/context, `oldNumber` for deletions).
    public let lineNumber: Int
    public let lineKind: DiffReviewLineKind
    public let hunkHeader: String?
    /// The selected diff line plus surrounding context lines with `+/-` prefixes.
    public let snippet: String
    public var comment: String
    public let createdAt: Date

    public init(
        id: String = UUID().uuidString,
        path: String,
        staged: Bool,
        lineNumber: Int,
        lineKind: DiffReviewLineKind,
        hunkHeader: String? = nil,
        snippet: String,
        comment: String,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.path = path
        self.staged = staged
        self.lineNumber = lineNumber
        self.lineKind = lineKind
        self.hunkHeader = hunkHeader
        self.snippet = snippet
        self.comment = comment
        self.createdAt = createdAt
    }

    /// Stable lookup key matching `DiffTextView.lineKey(lineNumber:kind:)`.
    public var lineKey: String {
        "\(lineNumber):\(lineKind.rawValue)"
    }
}

/// Session-scoped draft store for inline diff review comments, persisted in
/// `UserDefaults` so drafts survive navigating between files or app restarts
/// until the user sends or clears them.
@MainActor @Observable
public final class DiffReviewStore {
    private let defaults: UserDefaults
    private let storageKey: String
    private var bySession: [String: [DiffReviewComment]] = [:]

    public init(scope: String, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.storageKey = "hapi.diffReview.v1.\(scope)"
        self.bySession = Self.load(from: defaults, key: storageKey)
    }

    public func comments(forSession sessionId: String) -> [DiffReviewComment] {
        bySession[sessionId] ?? []
    }

    public func comments(forSession sessionId: String, path: String, staged: Bool) -> [DiffReviewComment] {
        comments(forSession: sessionId).filter { $0.path == path && $0.staged == staged }
    }

    public func comment(
        forSession sessionId: String,
        path: String,
        staged: Bool,
        lineNumber: Int,
        lineKind: DiffReviewLineKind
    ) -> DiffReviewComment? {
        comments(forSession: sessionId).first {
            $0.path == path && $0.staged == staged && $0.lineNumber == lineNumber && $0.lineKind == lineKind
        }
    }

    public func commentedLineKeys(forSession sessionId: String, path: String, staged: Bool) -> Set<String> {
        Set(comments(forSession: sessionId, path: path, staged: staged).map(\.lineKey))
    }

    /// Insert or replace the comment on `(path, staged, lineNumber, lineKind)`.
    /// A blank comment deletes any existing entry for that line.
    public func upsert(_ draft: DiffReviewComment, sessionId: String) {
        let trimmed = draft.comment.trimmingCharacters(in: .whitespacesAndNewlines)
        var list = bySession[sessionId] ?? []
        let existingIndex = list.firstIndex {
            $0.path == draft.path
                && $0.staged == draft.staged
                && $0.lineNumber == draft.lineNumber
                && $0.lineKind == draft.lineKind
        }
        if trimmed.isEmpty {
            if let existingIndex {
                list.remove(at: existingIndex)
            }
        } else {
            var normalized = draft
            normalized.comment = trimmed
            if let existingIndex {
                list[existingIndex] = normalized
            } else {
                list.append(normalized)
            }
        }
        if list.isEmpty {
            bySession.removeValue(forKey: sessionId)
        } else {
            bySession[sessionId] = list
        }
        save()
    }

    public func delete(id: String, sessionId: String) {
        guard var list = bySession[sessionId] else { return }
        list.removeAll { $0.id == id }
        if list.isEmpty {
            bySession.removeValue(forKey: sessionId)
        } else {
            bySession[sessionId] = list
        }
        save()
    }

    public func clear(sessionId: String) {
        guard bySession.removeValue(forKey: sessionId) != nil else { return }
        save()
    }

    /// Formats draft comments grouped by file path into a structured review
    /// prompt ready to send to the coding agent.
    public static func formatReviewPrompt(_ comments: [DiffReviewComment]) -> String {
        guard !comments.isEmpty else { return "" }
        var orderedPaths: [String] = []
        var grouped: [String: [DiffReviewComment]] = [:]
        for item in comments {
            if grouped[item.path] == nil {
                orderedPaths.append(item.path)
            }
            grouped[item.path, default: []].append(item)
        }

        var sections: [String] = [
            "Please review and address the following diff comments:"
        ]
        for path in orderedPaths {
            let fileComments = (grouped[path] ?? []).sorted { lhs, rhs in
                if lhs.lineNumber != rhs.lineNumber { return lhs.lineNumber < rhs.lineNumber }
                return lhs.createdAt < rhs.createdAt
            }
            var lines: [String] = ["### `\(path)`"]
            for item in fileComments {
                let kindLabel: String = switch item.lineKind {
                case .addition: "added"
                case .deletion: "removed"
                case .context: "context"
                }
                let sideLabel = item.staged ? "staged, \(kindLabel)" : kindLabel
                lines.append("")
                lines.append("**Line \(item.lineNumber)** (\(sideLabel)):")
                let snippet = item.snippet.trimmingCharacters(in: .newlines)
                if !snippet.isEmpty {
                    lines.append("```diff")
                    lines.append(snippet)
                    lines.append("```")
                }
                lines.append(item.comment)
            }
            sections.append(lines.joined(separator: "\n"))
        }
        return sections.joined(separator: "\n\n")
    }

    private func save() {
        if bySession.isEmpty {
            defaults.removeObject(forKey: storageKey)
            return
        }
        if let data = try? JSONEncoder().encode(bySession) {
            defaults.set(data, forKey: storageKey)
        }
    }

    private static func load(from defaults: UserDefaults, key: String) -> [String: [DiffReviewComment]] {
        guard let data = defaults.data(forKey: key),
              let decoded = try? JSONDecoder().decode([String: [DiffReviewComment]].self, from: data) else {
            return [:]
        }
        return decoded
    }
}
