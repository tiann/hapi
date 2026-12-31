import Foundation

/// `NativeIdDedupIdentity` (`shared/src/flavors.ts`): the native id identity
/// the hub merges session rows by, with every part that keeps two rows apart.
/// Carried on the list summary as `nativeIdDedup`. Absent for Kimi, DSH and
/// rows without an id: clients never collapse those. The hub merges confirmed
/// DSH duplicates itself, and clients show both rows until it does.
public struct NativeIdDedupIdentity: Codable, Hashable, Sendable {
    /// Metadata key holding the id (`codexSessionId`, …).
    public var field: String
    public var value: String
    /// Recorded machine for a machine-scoped field; nil when unscoped or none is recorded.
    public var machineId: String?
    /// Runtime binding for a field whose flavor declares one; nil otherwise.
    public var bindingId: String?

    public init(field: String, value: String, machineId: String? = nil, bindingId: String? = nil) {
        self.field = field
        self.value = value
        self.machineId = machineId
        self.bindingId = bindingId
    }

    /// Parts compare by UTF-8 code units, as the hub compares raw strings.
    /// Swift `String` equality uses canonical equivalence, which would merge a
    /// composed `é` with `e` + combining accent: two ids the hub keeps apart.
    public static func == (lhs: Self, rhs: Self) -> Bool {
        sameCodeUnits(lhs.field, rhs.field)
            && sameCodeUnits(lhs.value, rhs.value)
            && sameCodeUnits(lhs.machineId, rhs.machineId)
            && sameCodeUnits(lhs.bindingId, rhs.bindingId)
    }

    public func hash(into hasher: inout Hasher) {
        for part in [field, value, machineId, bindingId] {
            guard let part else {
                hasher.combine(false)
                continue
            }
            hasher.combine(true)
            hasher.combine(part.utf8.count)
            for unit in part.utf8 { hasher.combine(unit) }
        }
    }

    private static func sameCodeUnits(_ lhs: String?, _ rhs: String?) -> Bool {
        switch (lhs, rhs) {
        case (nil, nil): return true
        case let (lhs?, rhs?): return lhs.utf8.elementsEqual(rhs.utf8)
        default: return false
        }
    }
}

/// Port of `resolveNativeIdDedupIdentity` (`shared/src/flavors.ts`) and the
/// web list's `getSessionDedupKey` (`web/src/components/SessionList.tsx`).
public enum NativeIdDedup {
    /// Declared id field of each known flavor the hub merges by raw native id. Kimi and DSH are not.
    private static let dedupFieldByFlavor: [String: String] = [
        "agy": "agySessionId",
        "claude": "claudeSessionId",
        "codex": "codexSessionId",
        "copilot": "copilotSessionId",
        "cursor": "cursorSessionId",
        "gemini": "geminiSessionId",
        "grok": "grokSessionId",
        "hermes": "hermesSessionId",
        "opencode": "opencodeSessionId",
        "pi": "piSessionId",
    ]

    /// Every known flavor, including those never merged by raw id.
    private static let knownFlavors: Set<String> = Set(dedupFieldByFlavor.keys).union(["kimi", "dsh"])

    /// Hub legacy dedup order for rows without a known flavor (not the summary display order).
    private static let legacyDedupFields: [String] = [
        "codexSessionId", "claudeSessionId", "geminiSessionId", "opencodeSessionId",
        "grokSessionId", "cursorSessionId", "piSessionId", "agySessionId", "copilotSessionId",
    ]

    /// Only Gemini keeps one identity across machines.
    private static let unscopedFields: Set<String> = ["geminiSessionId"]

    /// Codex declares the runtime binding that is part of its identity.
    private static let runtimeBoundField = "codexSessionId"

    public static func isMachineScopedField(_ field: String) -> Bool {
        !unscopedFields.contains(field)
    }

    private static func value(of metadata: SessionMetadata, field: String) -> String? {
        switch field {
        case "agySessionId": return metadata.agySessionId
        case "claudeSessionId": return metadata.claudeSessionId
        case "codexSessionId": return metadata.codexSessionId
        case "copilotSessionId": return metadata.copilotSessionId
        case "cursorSessionId": return metadata.cursorSessionId
        case "geminiSessionId": return metadata.geminiSessionId
        case "grokSessionId": return metadata.grokSessionId
        case "hermesSessionId": return metadata.hermesSessionId
        case "opencodeSessionId": return metadata.opencodeSessionId
        case "piSessionId": return metadata.piSessionId
        default: return nil
        }
    }

    /// `resolveNativeIdDedupIdentity`: resolved from full metadata, never from the flattened summary id.
    public static func resolve(_ metadata: SessionMetadata) -> NativeIdDedupIdentity? {
        let fields: [String]
        if let flavor = metadata.flavor, knownFlavors.contains(flavor) {
            fields = dedupFieldByFlavor[flavor].map { [$0] } ?? []
        } else {
            fields = legacyDedupFields
        }
        for field in fields {
            guard let value = value(of: metadata, field: field), !value.isEmpty else { continue }
            let machineId = isMachineScopedField(field) ? metadata.machineId.flatMap { $0.isEmpty ? nil : $0 } : nil
            let bindingId = field == runtimeBoundField ? metadata.codexRuntime?.bindingId : nil
            return NativeIdDedupIdentity(field: field, value: value, machineId: machineId, bindingId: bindingId)
        }
        return nil
    }

    /// `getSessionDedupKey`: rows with equal keys are one conversation,
    /// compared exactly as the hub compares them (field, raw value, machine,
    /// runtime binding). The identity itself is the key, so ids containing any
    /// delimiter cannot join. Nil when the row never collapses: no identity,
    /// or a machine-scoped id without a recorded machine.
    public static func key(_ identity: NativeIdDedupIdentity?) -> NativeIdDedupIdentity? {
        guard let identity, !identity.value.isEmpty else { return nil }
        if isMachineScopedField(identity.field), identity.machineId == nil { return nil }
        return identity
    }
}
