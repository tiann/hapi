import Foundation

/// Shell-style prompt history recall for hardware keyboards (`↑` / `↓` when
/// the composer is empty). Pure value type so it can be tested deterministically.
public struct ComposerPromptRecall: Equatable, Sendable {
    /// Current 0-based index into deduplicated newest-first prompt history, or
    /// `nil` when editing a live draft.
    public private(set) var index: Int?
    private var stashedDraft = ""

    public init() {}

    public var isActive: Bool { index != nil }

    /// Handles hardware `↑`. Enters recall only when the live draft is empty so
    /// multiline drafts keep normal caret navigation.
    public mutating func stepUp(currentText: String, history: [String]) -> String? {
        let entries = Self.deduplicated(history)
        guard !entries.isEmpty else { return nil }
        if let current = index {
            let next = min(current + 1, entries.count - 1)
            index = next
            return entries[next]
        }
        guard currentText.isEmpty else { return nil }
        stashedDraft = currentText
        index = 0
        return entries[0]
    }

    /// Handles hardware `↓`. Only consumes the key while recall is active;
    /// stepping past index 0 exits recall and restores the stashed draft.
    public mutating func stepDown(history: [String]) -> String? {
        guard let current = index else { return nil }
        let entries = Self.deduplicated(history)
        if current > 0, current - 1 < entries.count {
            let next = current - 1
            index = next
            return entries[next]
        }
        index = nil
        let restored = stashedDraft
        stashedDraft = ""
        return restored
    }

    /// Exits recall (called on manual typing or after submitting a message).
    public mutating func reset() {
        index = nil
        stashedDraft = ""
    }

    private static func deduplicated(_ history: [String]) -> [String] {
        var result: [String] = []
        result.reserveCapacity(history.count)
        for raw in history {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if result.last != trimmed {
                result.append(trimmed)
            }
        }
        return result
    }
}
