import Foundation
import HapiProtocol

/// Pure context-window usage presentation model (mirrors `web/src/chat/modelConfig.ts`
/// and `web/src/components/AssistantChat/StatusBar.tsx`) plus elapsed-duration
/// formatting for active turns.
public struct ContextWindowMetrics: Equatable, Sendable {
    public enum Severity: Equatable, Sendable {
        case normal
        case warning
        case danger
    }

    public static let warningThresholdPercent = 70
    public static let dangerThresholdPercent = 90
    private static let headroomTokens = 10_000
    private static let defaultClaudeWindow = 200_000
    private static let largeClaudeWindow = 1_000_000
    private static let defaultCodexWindow = 258_400
    private static let defaultPiWindow = 200_000

    public let contextSize: Int
    public let maxContextSize: Int?
    public let inputTokens: Int
    public let outputTokens: Int
    public let cacheRead: Int
    public let cacheCreation: Int
    public let model: String?

    public init(
        contextSize: Int,
        maxContextSize: Int?,
        inputTokens: Int,
        outputTokens: Int,
        cacheRead: Int,
        cacheCreation: Int,
        model: String?
    ) {
        self.contextSize = contextSize
        self.maxContextSize = maxContextSize
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cacheRead = cacheRead
        self.cacheCreation = cacheCreation
        self.model = model
    }

    public var fractionUsed: Double? {
        guard let maxContextSize, maxContextSize > 0 else { return nil }
        return min(1, max(0, Double(contextSize) / Double(maxContextSize)))
    }

    public var usedPercent: Int? {
        guard let fractionUsed else { return nil }
        return min(100, max(0, Int((fractionUsed * 100).rounded())))
    }

    public var remainingPercent: Int? {
        usedPercent.map { 100 - $0 }
    }

    public var severity: Severity {
        guard let maxContextSize, maxContextSize > 0 else { return .normal }
        let pct = (Double(contextSize) / Double(maxContextSize)) * 100
        if pct >= Double(Self.dangerThresholdPercent) { return .danger }
        if pct >= Double(Self.warningThresholdPercent) { return .warning }
        return .normal
    }

    /// Resolves display metrics from the reducer's latest usage record.
    /// Returns `nil` when no usage has been observed or `contextSize <= 0`.
    public static func resolve(
        usage: LatestUsage?,
        sessionModel: String?,
        flavor: String?
    ) -> ContextWindowMetrics? {
        guard let usage else { return nil }
        let contextSize = Int(usage.contextSize.rounded())
        guard contextSize > 0 else { return nil }

        let resolvedModel = usage.model?.isEmpty == false ? usage.model : sessionModel
        let explicitMax: Int? = if let cw = usage.contextWindow, cw.isFinite, cw > 0 {
            Int(cw.rounded())
        } else {
            nil
        }
        let maxContext = explicitMax ?? fallbackBudgetTokens(model: resolvedModel, flavor: flavor)

        return ContextWindowMetrics(
            contextSize: contextSize,
            maxContextSize: maxContext,
            inputTokens: max(0, Int(usage.inputTokens.rounded())),
            outputTokens: max(0, Int(usage.outputTokens.rounded())),
            cacheRead: max(0, Int(usage.cacheRead.rounded())),
            cacheCreation: max(0, Int(usage.cacheCreation.rounded())),
            model: resolvedModel
        )
    }

    /// Fallback conservative context budget when the server did not report an
    /// explicit `contextWindow` (port of `getContextBudgetTokens` in
    /// `web/src/chat/modelConfig.ts`).
    public static func fallbackBudgetTokens(model: String?, flavor: String?) -> Int? {
        if flavor == "codex" {
            return max(1, defaultCodexWindow - headroomTokens)
        }
        if flavor == "pi" {
            return max(1, defaultPiWindow - headroomTokens)
        }
        if flavor == "cursor" {
            guard let trimmed = model?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let window = parseCursorWireContextWindow(trimmed) else { return nil }
            return max(1, window - headroomTokens)
        }
        guard flavor == "claude" else { return nil }

        let trimmed = model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let windowTokens: Int?
        if trimmed.isEmpty {
            windowTokens = defaultClaudeWindow
        } else if isClaudePreset(trimmed) || trimmed.hasPrefix("claude-") || trimmed.hasSuffix("[1m]") {
            let isLarge = isClaudePreset(trimmed)
                || trimmed.hasSuffix("[1m]")
                || trimmed.hasPrefix("claude-fable")
            windowTokens = isLarge ? largeClaudeWindow : defaultClaudeWindow
        } else {
            windowTokens = nil
        }
        guard let windowTokens else { return nil }
        return max(1, windowTokens - headroomTokens)
    }

    private static func isClaudePreset(_ model: String) -> Bool {
        switch model {
        case "default", "opus", "fable", "sonnet", "haiku":
            return true
        default:
            return false
        }
    }

    private static func parseCursorWireContextWindow(_ model: String) -> Int? {
        guard let open = model.firstIndex(of: "["),
              let close = model[open...].firstIndex(of: "]"),
              open < close else { return nil }
        let inside = model[model.index(after: open)..<close]
        for segment in inside.split(separator: ",") {
            let part = segment.trimmingCharacters(in: .whitespaces)
            guard let eq = part.firstIndex(of: "=") else { continue }
            let key = part[..<eq].trimmingCharacters(in: .whitespaces)
            guard key == "context" else { continue }
            let raw = part[part.index(after: eq)...].trimmingCharacters(in: .whitespaces).lowercased()
            let digits = raw.prefix(while: \.isNumber)
            guard let value = Int(digits), value > 0 else { return nil }
            return raw.hasSuffix("k") ? value * 1_000 : value
        }
        return nil
    }

    /// Compact token count matching Web (`1.2M`, `45k`, `850`).
    public static func formatTokens(_ value: Int) -> String {
        if value >= 1_000_000 {
            return String(format: "%.1fM", Double(value) / 1_000_000.0)
        }
        if value >= 1_000 {
            return "\(Int((Double(value) / 1_000.0).rounded()))k"
        }
        return "\(value)"
    }

    /// Formats elapsed wall-clock time for an active turn (`0:05`, `1:23`, `1:02:10`).
    public static func formatElapsed(sinceMs startedAtMs: Int, nowMs: Int) -> String {
        let totalSeconds = max(0, (nowMs - startedAtMs) / 1_000)
        let hours = totalSeconds / 3_600
        let minutes = (totalSeconds % 3_600) / 60
        let seconds = totalSeconds % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, seconds)
        }
        return String(format: "%d:%02d", minutes, seconds)
    }
}

/// Aggregated uncommitted git diff stats for the current session (staged + unstaged).
public struct SessionGitDiffStats: Equatable, Sendable {
    public let insertions: Int
    public let deletions: Int
    public let changedFiles: Int

    public init(insertions: Int, deletions: Int, changedFiles: Int) {
        self.insertions = insertions
        self.deletions = deletions
        self.changedFiles = changedFiles
    }

    public var hasChanges: Bool {
        changedFiles > 0 || insertions > 0 || deletions > 0
    }

    public static func combine(unstaged: DiffSummary, staged: DiffSummary) -> SessionGitDiffStats {
        let uniqueFiles = Set(unstaged.files.map(\.file) + staged.files.map(\.file))
        return SessionGitDiffStats(
            insertions: unstaged.insertions + staged.insertions,
            deletions: unstaged.deletions + staged.deletions,
            changedFiles: uniqueFiles.count
        )
    }
}
