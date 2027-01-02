import HapiProtocol
import Testing
@testable import HapiClient

/// The rules of the web `ScheduleTimePicker.tsx`.
@Suite struct LimitResetTests {
    private func bucket(_ window: String, _ remaining: Double, _ resetsAt: Double?, group: String? = nil) -> UsageQuotasResponse.Bucket {
        .init(
            id: window, label: window, window: window, group: group,
            remainingPercent: remaining, usedPercent: 100 - remaining, resetsAt: resetsAt
        )
    }

    private func next(_ agent: AgentFlavor, model: String?, _ buckets: [UsageQuotasResponse.Bucket]) -> Int? {
        LimitReset.next(
            accounts: [.init(agent: agent, status: "ok", buckets: buckets)],
            agent: agent, model: model, now: 1_000
        )
    }

    @Test func theLastUsedUpLimitDecidesElseTheNextReset() {
        #expect(next(.codex, model: nil, [bucket("5h", 40, 5_000), bucket("weekly", 60, 9_000)]) == 5_000)
        #expect(next(.codex, model: nil, [bucket("5h", 0, 5_000), bucket("weekly", 0, 9_000)]) == 9_000)
        #expect(next(.codex, model: nil, [bucket("5h", 0, nil), bucket("weekly", 60, 9_000)]) == nil)
        // A limit whose reset has passed no longer blocks.
        #expect(next(.codex, model: nil, [bucket("5h", 0, 500), bucket("weekly", 60, 9_000)]) == 9_000)
    }

    @Test func aModelLimitCountsOnlyForItsOwnModel() {
        let claude = [bucket("5h", 0, 5_000), bucket("weekly", 0, 9_000, group: "opus 5.6")]
        #expect(next(.claude, model: "opus", claude) == 9_000)
        #expect(next(.claude, model: "claude-sonnet-5", claude) == 5_000)

        let agy = [bucket("5h", 0, 5_000, group: "Gemini Models"), bucket("5h", 0, 7_000, group: "Claude and GPT models")]
        #expect(next(.agy, model: "gpt-oss-120b", agy) == 7_000)
        #expect(next(.agy, model: nil, agy) == 5_000)
    }
}
