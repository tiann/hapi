import HapiProtocol

/// When the limit that can stop a session resets (web `ScheduleTimePicker.tsx`).
public enum LimitReset {
    /// The agents whose quota the runner reads.
    static let agents: Set<AgentFlavor> = [.claude, .codex, .agy, .cursor]

    private static let windows: Set<String> = ["5h", "weekly", "billing"]
    private static let families = ["claude", "gpt", "gemini"]

    /// The last reset among used-up limits, or the next reset when none is used
    /// up, in epoch milliseconds. Nil when that time is not known.
    public static func next(
        accounts: [UsageQuotasResponse.Account],
        agent: AgentFlavor,
        model: String?,
        now: Int
    ) -> Int? {
        guard let account = accounts.first(where: { $0.agent == agent && $0.status == "ok" }) else { return nil }
        let current = limits(of: account, model: model?.lowercased() ?? "")
            .filter { $0.resetsAt.map { $0 > Double(now) } ?? true }
        let usedUp = current.filter { $0.remainingPercent <= 0 }
        let resets = (usedUp.isEmpty ? current : usedUp).compactMap(\.resetsAt)
        if usedUp.isEmpty { return resets.min().map { Int($0) } }
        return resets.count == usedUp.count ? resets.max().map { Int($0) } : nil
    }

    private static func limits(of account: UsageQuotasResponse.Account, model: String) -> [UsageQuotasResponse.Bucket] {
        let known = account.buckets.filter { $0.window.map { windows.contains($0) } ?? false }
        let accountWide = known.filter { $0.group == nil }
        if account.agent == .claude {
            // A single-model weekly limit counts only for that model. Names only:
            // a session on the alias `opus` has no version to compare with `opus 4.7`.
            return known.filter { bucket in
                guard let group = bucket.group?.lowercased() else { return true }
                return group.split { !("a"..."z").contains($0) }.allSatisfy { model.contains($0) }
            }
        }
        if account.agent == .agy, accountWide.isEmpty {
            let family = families.first { model.contains($0) }
            let match = known.first { bucket in family.map { bucket.group?.lowercased().contains($0) ?? false } ?? false }
            let group = (match ?? known.first)?.group
            return known.filter { $0.group == group }
        }
        return accountWide
    }
}
