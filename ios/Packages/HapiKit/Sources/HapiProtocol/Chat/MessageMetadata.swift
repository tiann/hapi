import Foundation

// Port of web/src/components/AssistantChat/messages/MessageMetadata.tsx
// (`buildMessageMetadataLabels`, per-message / response-group path) and
// web/src/chat/responseGroupAggregation.ts. Round summaries are not reduced
// on iOS yet, so the labels always describe the message or its summed
// response group.

/// Metadata shown in a per-message details popup. Every row is a
/// pre-formatted line; an empty list means the message carries no usage
/// signal at all.
public struct MessageMetadataInput: Equatable, Sendable {
    public var durationMs: Double?
    public var usage: UsageData?
    public var model: String?
    /// Distinct turn count of the surrounding response group (>= 2 = aggregated).
    public var turnCount: Int?

    public init(durationMs: Double? = nil, usage: UsageData? = nil, model: String? = nil, turnCount: Int? = nil) {
        self.durationMs = durationMs
        self.usage = usage
        self.model = model
        self.turnCount = turnCount
    }
}

/// Port of `buildMessageMetadataLabels`.
public func buildMessageMetadataLabels(_ metadata: MessageMetadataInput) -> [String] {
    var parts: [String] = []
    let isAggregated = (metadata.turnCount ?? 0) >= 2

    if let durationMs = metadata.durationMs, durationMs >= 0 {
        parts.append("Duration: \(formatMetadataDuration(durationMs))")
    }

    let tier = metadata.usage?.serviceTier.flatMap { $0.isEmpty ? nil : $0 }
    let isStandardTier = tier?.lowercased() == "standard"
    if let model = metadata.model, !model.isEmpty {
        // Pluralize when the aggregate joined several model ids.
        var label = "\(isAggregated && model.contains(", ") ? "Models" : "Model"): \(model)"
        if let tier, !isStandardTier { label += " (\(tier))" }
        parts.append(label)
    } else if let tier, !isStandardTier {
        parts.append("Tier: \(tier)")
    }

    if let usage = metadata.usage {
        let total = usage.inputTokens + usage.outputTokens
        parts.append(
            "Tokens: \(formatGroupedNumber(total)) total "
                + "(\(formatGroupedNumber(usage.inputTokens)) in / \(formatGroupedNumber(usage.outputTokens)) out)"
        )
    }

    if let turnCount = metadata.turnCount, turnCount >= 2 {
        parts.append("\(turnCount) turns")
    }
    return parts
}

/// Port of web `formatDuration`: one-decimal seconds below a minute, whole
/// h/m/s segments above. Always uses the dot decimal separator.
func formatMetadataDuration(_ ms: Double) -> String {
    let seconds = ms / 1000
    if seconds < 60 { return String(format: "%.1fs", seconds) }

    let totalSeconds = Int((seconds + 0.5).rounded(.down))
    let hours = totalSeconds / 3_600
    let minutes = (totalSeconds % 3_600) / 60
    let remainingSeconds = totalSeconds % 60
    var parts: [String] = []
    if hours > 0 { parts.append("\(hours)h") }
    if minutes > 0 { parts.append("\(minutes)m") }
    if remainingSeconds > 0 { parts.append("\(remainingSeconds)s") }
    return parts.joined(separator: " ")
}

/// Integer with en-US grouping (`1,234`), independent of the device locale.
func formatGroupedNumber(_ value: Double) -> String {
    guard value.isFinite, abs(value) < 9.0e15 else { return "0" }
    let rounded = Int((value + 0.5).rounded(.down))
    let digits = String(abs(rounded))
    var grouped = ""
    for (offset, digit) in digits.enumerated() {
        if offset > 0, (digits.count - offset) % 3 == 0 { grouped.append(",") }
        grouped.append(digit)
    }
    return rounded < 0 ? "-" + grouped : grouped
}

// MARK: - Response-group aggregation

/// Summed metadata for one response group (a run of assistant-role blocks
/// bounded by user text / agent events / user-source CLI output). Injected
/// onto the group's first block, these values REPLACE that block's own
/// per-message fields; a group has no single duration.
public struct AggregatedAssistantMeta: Equatable, Sendable {
    public var usage: UsageData?
    public var model: String?
    public var turnCount: Int
}

private struct TurnSource {
    var localId: String?
    var model: String?
    var usage: UsageData?
    var createdAt: Int
}

/// One turn source per underlying agent message the visible block
/// represents: every member of a tool group, one for other assistant kinds.
private func turnSources(_ block: VisibleChatBlock) -> [TurnSource] {
    switch block {
    case .toolGroup(let group):
        return group.tools.map {
            TurnSource(localId: $0.localId, model: $0.model, usage: $0.usage, createdAt: $0.createdAt)
        }
    case .block(let chatBlock):
        switch chatBlock {
        case .agentText(let value):
            return [TurnSource(localId: value.localId, model: value.model, usage: value.usage, createdAt: value.createdAt)]
        case .agentReasoning(let value):
            return [TurnSource(localId: value.localId, model: value.model, usage: value.usage, createdAt: value.createdAt)]
        case .cliOutput(let value):
            return [TurnSource(localId: value.localId, model: value.model, usage: value.usage, createdAt: value.createdAt)]
        case .toolCall(let value):
            return [TurnSource(localId: value.localId, model: value.model, usage: value.usage, createdAt: value.createdAt)]
        default:
            return []
        }
    }
}

/// Fallback turn key when no CLI-stamped `localId` exists: blocks derived
/// from one agent message share `(model, usage totals, createdAt)`.
private func turnFingerprint(_ turn: TurnSource) -> String {
    guard let usage = turn.usage else { return "m=\(turn.model ?? "")|u=|c=\(turn.createdAt)" }
    return [
        "m=\(turn.model ?? "")",
        "i=\(usage.inputTokens)",
        "o=\(usage.outputTokens)",
        "cc=\(usage.cacheCreationInputTokens.map { String($0) } ?? "")",
        "cr=\(usage.cacheReadInputTokens.map { String($0) } ?? "")",
        "t=\(usage.serviceTier ?? "")",
        "c=\(turn.createdAt)",
    ].joined(separator: "|")
}

private func sumOptional(_ a: Double?, _ b: Double?) -> Double? {
    if a == nil, b == nil { return nil }
    return (a ?? 0) + (b ?? 0)
}

/// A mixed-tier group reports the first turn's tier.
private func addUsage(_ target: UsageData, _ addend: UsageData) -> UsageData {
    UsageData(
        inputTokens: target.inputTokens + addend.inputTokens,
        outputTokens: target.outputTokens + addend.outputTokens,
        cacheCreationInputTokens: sumOptional(target.cacheCreationInputTokens, addend.cacheCreationInputTokens),
        cacheReadInputTokens: sumOptional(target.cacheReadInputTokens, addend.cacheReadInputTokens),
        serviceTier: target.serviceTier
    )
}

func visibleBlockID(_ block: VisibleChatBlock) -> String {
    switch block {
    case .block(let chatBlock): return chatBlock.id
    case .toolGroup(let group): return group.id
    }
}

/// Port of `aggregateResponseGroups`: a map keyed by each response group's
/// first visible block id. Groups spanning two or more distinct turns
/// produce an entry; so does a single-turn group that starts with a tool
/// group, whose usage/model would otherwise be unreachable (a tool group
/// has no metadata of its own).
public func aggregateResponseGroups(_ blocks: [VisibleChatBlock]) -> [String: AggregatedAssistantMeta] {
    var aggregates: [String: AggregatedAssistantMeta] = [:]
    var firstBlockID: String?
    var firstIsToolGroup = false
    // Only the immediately previous turn's key dedups, so a later turn with
    // a coinciding fingerprint still counts.
    var previousTurnKey: String?
    var models: [String] = []
    var usage: UsageData?
    var turnCount = 0

    func flush() {
        defer {
            firstBlockID = nil
            firstIsToolGroup = false
            previousTurnKey = nil
            models = []
            usage = nil
            turnCount = 0
        }
        guard let firstBlockID else { return }
        let salvageToolGroupTurn = firstIsToolGroup && turnCount < 2 && (usage != nil || !models.isEmpty)
        guard turnCount >= 2 || salvageToolGroupTurn else { return }
        aggregates[firstBlockID] = AggregatedAssistantMeta(
            usage: usage,
            model: models.isEmpty ? nil : models.joined(separator: ", "),
            turnCount: turnCount
        )
    }

    for block in blocks {
        guard visibleBlockRole(block) == .assistant else {
            flush()
            continue
        }
        if firstBlockID == nil {
            firstBlockID = visibleBlockID(block)
            if case .toolGroup = block { firstIsToolGroup = true }
        }
        for turn in turnSources(block) {
            // Blocks with no turn signal at all must not inflate the count.
            if turn.localId == nil, turn.usage == nil, turn.model == nil { continue }
            let key = turn.localId.map { "id:\($0)" } ?? "fp:\(turnFingerprint(turn))"
            if key == previousTurnKey { continue }
            previousTurnKey = key

            turnCount += 1
            if let model = turn.model, !models.contains(model) { models.append(model) }
            if let turnUsage = turn.usage {
                usage = usage.map { addUsage($0, turnUsage) } ?? turnUsage
            }
        }
    }
    flush()
    return aggregates
}

/// Metadata input for one visible block: its own usage fields, replaced
/// wholesale by the response-group aggregate when the block leads its group.
public func messageMetadataForBlock(
    _ block: VisibleChatBlock,
    aggregates: [String: AggregatedAssistantMeta] = [:]
) -> MessageMetadataInput? {
    if let aggregate = aggregates[visibleBlockID(block)] {
        return MessageMetadataInput(usage: aggregate.usage, model: aggregate.model, turnCount: aggregate.turnCount)
    }
    guard case .block(let chatBlock) = block else { return nil }
    func input(_ durationMs: Int?, _ usage: UsageData?, _ model: String?) -> MessageMetadataInput {
        MessageMetadataInput(durationMs: durationMs.map(Double.init), usage: usage, model: model)
    }
    switch chatBlock {
    case .agentText(let value): return input(value.durationMs, value.usage, value.model)
    case .agentReasoning(let value): return input(value.durationMs, value.usage, value.model)
    case .codexReview(let value): return input(value.durationMs, value.usage, value.model)
    case .cliOutput(let value):
        return value.source == .user ? nil : input(value.durationMs, value.usage, value.model)
    case .toolCall(let value): return input(value.durationMs, value.usage, value.model)
    default: return nil
    }
}
