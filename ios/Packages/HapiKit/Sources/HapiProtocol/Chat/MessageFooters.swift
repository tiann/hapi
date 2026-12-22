import Foundation

// The action row under a transcript message (web `MessageActions`): copy,
// share, details and time. Mirrors the Android `ResponseFooters.kt`.

/// The action row closing one agent response: ONE row under the LAST block
/// of each run of assistant-role blocks (runs are bounded by user text,
/// agent events and user-source CLI output — the web card join). The
/// user's own messages carry no row.
public struct MessageFooter: Equatable, Sendable {
    /// The run's prose (agent text, assistant CLI output, Codex review), each
    /// part trimmed and joined by a blank line; reasoning and tools are
    /// excluded (web `getAssistantCopyText`). Nil when there is none.
    public var copyText: String?
    /// Pre-formatted usage lines of the run's first block that has any.
    public var detailLabels: [String]
    /// Epoch ms: when the run's newest block appeared.
    public var timestamp: Int

    public init(copyText: String?, detailLabels: [String], timestamp: Int) {
        self.copyText = copyText
        self.detailLabels = detailLabels
        self.timestamp = timestamp
    }
}

/// Footers keyed by the id of each run's last visible block.
public func buildMessageFooters(_ blocks: [VisibleChatBlock]) -> [String: MessageFooter] {
    let aggregates = aggregateResponseGroups(blocks)
    var footers: [String: MessageFooter] = [:]
    var run: [VisibleChatBlock] = []

    func flush() {
        guard let last = run.last else { return }
        let text = run.compactMap(copyablePart).joined(separator: "\n\n")
        var labels: [String] = []
        for block in run {
            labels = messageMetadataForBlock(block, aggregates: aggregates).map(buildMessageMetadataLabels) ?? []
            if !labels.isEmpty { break }
        }
        footers[visibleBlockID(last)] = MessageFooter(
            copyText: text.isEmpty ? nil : text,
            detailLabels: labels,
            timestamp: run.map(activityTimestamp).max() ?? 0
        )
        run = []
    }

    for block in blocks {
        if visibleBlockRole(block) == .assistant { run.append(block) } else { flush() }
    }
    flush()
    return footers
}

/// The shareable text of the turn containing `anchorID`: the user prompt as
/// a Markdown quote, then every response's prose up to the next prompt.
/// Nil when the turn has no text at all.
public func turnShareText(_ blocks: [VisibleChatBlock], anchorID: String) -> String? {
    guard let anchor = blocks.firstIndex(where: { visibleBlockID($0) == anchorID }) else { return nil }
    func prompt(_ block: VisibleChatBlock) -> UserTextBlock? {
        if case .block(.userText(let value)) = block { return value }
        return nil
    }
    let start = blocks[...anchor].lastIndex(where: { prompt($0) != nil })
    let bodyStart = start.map { $0 + 1 } ?? 0
    let end = blocks[(anchor + 1)...].firstIndex(where: { prompt($0) != nil }) ?? blocks.count

    var parts: [String] = []
    if let start, let value = prompt(blocks[start]), let text = nonEmpty(value.translatedFrom ?? value.text) {
        parts.append(text.split(separator: "\n", omittingEmptySubsequences: false).map { "> \($0)" }.joined(separator: "\n"))
    }
    if bodyStart < end {
        parts.append(contentsOf: blocks[bodyStart..<end]
            .filter { visibleBlockRole($0) == .assistant }
            .compactMap(copyablePart))
    }
    return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
}

private func nonEmpty(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private func copyablePart(_ block: VisibleChatBlock) -> String? {
    guard case .block(let chatBlock) = block else { return nil }
    switch chatBlock {
    case .agentText(let value): return nonEmpty(value.text)
    case .cliOutput(let value): return nonEmpty(value.text)
    case .codexReview(let value): return nonEmpty(formatCodexReviewText(value.review))
    case .displayLinks(let value):
        let text = formatDisplayLinksText(value.urls)
        return text.isEmpty ? nil : text
    default: return nil
    }
}

/// Link cards enter copy/share text as title (when present) plus full href.
public func formatDisplayLinksText(_ urls: [DisplayLinkItem]) -> String {
    urls.compactMap { item in
        guard !item.href.isEmpty else { return nil }
        let href = item.href
        if let title = nonEmpty(item.title ?? "") {
            return "\(title)\n\(href)"
        }
        return href
    }.joined(separator: "\n\n")
}

/// Port of web `formatCodexReviewText` (assistant-runtime.ts), the review
/// card's copy text.
public func formatCodexReviewText(_ review: CodexReview) -> String {
    var lines = ["Codex review"]
    if let correctness = review.overallCorrectness, !correctness.isEmpty { lines.append("Overall: \(correctness)") }
    if let explanation = review.overallExplanation, !explanation.isEmpty { lines += ["", explanation] }
    if !review.findings.isEmpty {
        lines += ["", "Findings:"]
        for finding in review.findings {
            let priority = finding.priority.map { "[P\(formatWireNumber($0))] " } ?? ""
            var location = ""
            if let path = finding.filePath, !path.isEmpty {
                var range = ""
                if let start = finding.lineStart {
                    range = ":\(formatWireNumber(start))"
                    if let end = finding.lineEnd, end != start { range += "-\(formatWireNumber(end))" }
                }
                location = " (\(path)\(range))"
            }
            lines.append("- \(priority)\(finding.title)\(location)")
            lines.append("  \(finding.body)")
        }
    }
    return lines.joined(separator: "\n")
}

/// JS number formatting for integral wire doubles (`1.0` → `1`).
private func formatWireNumber(_ value: Double) -> String {
    value.truncatingRemainder(dividingBy: 1) == 0 && abs(value) < 1e15 ? String(Int(value)) : String(value)
}

/// When one block appeared. Tool completion times are deliberately ignored:
/// a result streaming into an earlier tool must not change the footer, or
/// every member output would reconfigure the response's last transcript row.
private func activityTimestamp(_ block: VisibleChatBlock) -> Int {
    switch block {
    case .toolGroup(let group):
        return group.tools.reduce(group.createdAt) { max($0, $1.createdAt) }
    case .block(let chatBlock):
        return chatBlock.createdAt
    }
}
