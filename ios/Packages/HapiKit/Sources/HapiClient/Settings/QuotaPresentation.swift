import Foundation
import HapiProtocol

/// Condenses multi-line CLI stderr dumps, JSON error blobs, and stack traces
/// into a single human-readable line so partial fetch failures never flood
/// compact cards or banners.
public enum ConciseErrorSummary {
    /// Extract a single concise line from a potentially noisy error payload.
    public static func concise(_ raw: String, maxLength: Int = 120) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }

        if let extracted = extractJSONErrorMessage(from: trimmed) {
            return clamp(collapseWhitespace(extracted), maxLength: maxLength)
        }

        let normalized = trimmed
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        let chosen = lines.first(where: { !isNoiseLine($0) }) ?? lines.first ?? trimmed
        return clamp(collapseWhitespace(chosen), maxLength: maxLength)
    }

    /// True when the raw error contains extra lines or characters beyond the
    /// concise summary, warranting an optional expand control.
    public static func hasExtraDetail(raw: String, concise: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return collapseWhitespace(trimmed) != concise || trimmed.contains("\n")
    }

    private static func isNoiseLine(_ line: String) -> Bool {
        if line == "{" || line == "}" || line == "[" || line == "]" {
            return true
        }
        if line.allSatisfy({ $0 == "-" || $0 == "=" || $0 == "*" }) {
            return true
        }
        if line.hasPrefix("at ") || line.hasPrefix("Traceback (most recent call last)") {
            return true
        }
        return false
    }

    private static func extractJSONErrorMessage(from text: String) -> String? {
        guard let braceIndex = text.firstIndex(of: "{") else { return nil }
        let prefix = text[..<braceIndex].trimmingCharacters(in: .whitespacesAndNewlines)
        let jsonSlice = String(text[braceIndex...])
        guard let data = jsonSlice.data(using: .utf8),
              let value = try? HapiJSON.decoder.decode(JSONValue.self, from: data),
              let extracted = findMessage(in: value) else {
            return nil
        }
        let cleaned = collapseWhitespace(extracted)
        guard !cleaned.isEmpty else { return nil }
        if !prefix.isEmpty {
            let cleanPrefix = collapseWhitespace(prefix)
            if cleanPrefix.hasSuffix(":") {
                return "\(cleanPrefix) \(cleaned)"
            }
            return "\(cleanPrefix): \(cleaned)"
        }
        return cleaned
    }

    private static func findMessage(in value: JSONValue) -> String? {
        guard case .object(let dict) = value else { return nil }
        for key in ["message", "detail", "error_description"] {
            if case .string(let text)? = dict[key],
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return text
            }
        }
        if let nested = dict["error"] {
            switch nested {
            case .string(let text) where !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
                return text
            case .object:
                if let inner = findMessage(in: nested) {
                    return inner
                }
            default:
                break
            }
        }
        return nil
    }

    private static func collapseWhitespace(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    private static func clamp(_ text: String, maxLength: Int) -> String {
        guard maxLength > 1, text.count > maxLength else { return text }
        let cutoff = text.index(text.startIndex, offsetBy: maxLength - 1)
        var head = String(text[..<cutoff])
        while let last = head.last, last.isWhitespace || last == "," || last == ";" || last == ":" {
            head.removeLast()
        }
        return head + "…"
    }
}

/// Partition of one machine's visible CLI accounts into healthy quota rows
/// versus failed/unauthenticated accounts that should not drown healthy data.
public struct QuotaAccountPartition: Sendable {
    public let healthy: [UsageQuotasResponse.Account]
    public let unavailable: [UsageQuotasResponse.Account]

    public init(
        healthy: [UsageQuotasResponse.Account],
        unavailable: [UsageQuotasResponse.Account]
    ) {
        self.healthy = healthy
        self.unavailable = unavailable
    }
}

/// Machine-level display plan for `UsageQuotasSection`, keeping partial fetch
/// errors and unrelated machines tucked away behind disclosures.
public struct QuotaDisplayPlan: Sendable {
    public let primaryMachines: [UsageQuotasResponse.Machine]
    public let unavailableMachines: [UsageQuotasResponse.Machine]
    public let otherMachines: [UsageQuotasResponse.Machine]

    public var isEmpty: Bool {
        primaryMachines.isEmpty && unavailableMachines.isEmpty && otherMachines.isEmpty
    }

    public init(
        primaryMachines: [UsageQuotasResponse.Machine],
        unavailableMachines: [UsageQuotasResponse.Machine],
        otherMachines: [UsageQuotasResponse.Machine]
    ) {
        self.primaryMachines = primaryMachines
        self.unavailableMachines = unavailableMachines
        self.otherMachines = otherMachines
    }
}

/// Pure helpers governing how partial quota failures are separated from healthy
/// accounts/machines and scoped to the active chat's machine when appropriate.
public enum QuotaPresentation {
    public static func isRunnerUnsupported(_ machine: UsageQuotasResponse.Machine) -> Bool {
        !machine.supported
            || (machine.accounts.isEmpty && machine.error?.contains("RPC method not available") == true)
    }

    public static func isAccountHealthy(_ account: UsageQuotasResponse.Account) -> Bool {
        if !account.buckets.isEmpty {
            return true
        }
        if let credits = account.creditsLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !credits.isEmpty {
            return true
        }
        return account.status == "ok" || account.status == "custom_provider"
    }

    public static func partitionAccounts(
        _ accounts: [UsageQuotasResponse.Account]
    ) -> QuotaAccountPartition {
        var healthy: [UsageQuotasResponse.Account] = []
        var unavailable: [UsageQuotasResponse.Account] = []
        for account in accounts {
            if isAccountHealthy(account) {
                healthy.append(account)
            } else {
                unavailable.append(account)
            }
        }
        return QuotaAccountPartition(healthy: healthy, unavailable: unavailable)
    }

    public static func isMachineHealthy(_ machine: UsageQuotasResponse.Machine) -> Bool {
        guard !isRunnerUnsupported(machine) else { return false }
        let accounts = partitionAccounts(machine.visibleAccounts)
        return !accounts.healthy.isEmpty
    }

    /// Build a display plan from the hub's online machine list.
    ///
    /// - When `preferredMachineId` matches an entry in `machines`, that machine
    ///   becomes the primary focus and all other machines are moved into
    ///   `otherMachines` so unrelated machine failures never clutter a chat's
    ///   context sheet.
    /// - Otherwise, healthy machines are shown first and failing/unsupported
    ///   machines are grouped into `unavailableMachines`.
    public static func plan(
        machines: [UsageQuotasResponse.Machine],
        preferredMachineId: String? = nil
    ) -> QuotaDisplayPlan {
        let relevant = machines.filter {
            !$0.supported || $0.error?.isEmpty == false || !$0.visibleAccounts.isEmpty
        }
        if let preferredId = preferredMachineId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !preferredId.isEmpty,
           let preferred = relevant.first(where: { $0.machineId == preferredId }) {
            let others = relevant.filter { $0.machineId != preferredId }
            if isMachineHealthy(preferred) {
                return QuotaDisplayPlan(
                    primaryMachines: [preferred],
                    unavailableMachines: [],
                    otherMachines: others
                )
            }
            return QuotaDisplayPlan(
                primaryMachines: [],
                unavailableMachines: [preferred],
                otherMachines: others
            )
        }

        var primary: [UsageQuotasResponse.Machine] = []
        var unavailable: [UsageQuotasResponse.Machine] = []
        for machine in relevant {
            if isMachineHealthy(machine) {
                primary.append(machine)
            } else {
                unavailable.append(machine)
            }
        }
        return QuotaDisplayPlan(
            primaryMachines: primary,
            unavailableMachines: unavailable,
            otherMachines: []
        )
    }
}
