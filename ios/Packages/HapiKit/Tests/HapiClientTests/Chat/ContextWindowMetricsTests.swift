import HapiClient
import HapiProtocol
import Testing

@Suite("ContextWindowMetrics")
struct ContextWindowMetricsTests {
    @Test func resolvesExplicitWindowAndSeverityThresholds() throws {
        let normalUsage = LatestUsage(
            inputTokens: 1_000,
            outputTokens: 500,
            cacheCreation: 2_000,
            cacheRead: 50_000,
            contextSize: 60_000,
            contextWindow: 200_000,
            model: "claude-sonnet-4",
            timestamp: 1_000
        )
        let normal = try #require(ContextWindowMetrics.resolve(usage: normalUsage, sessionModel: nil, flavor: "claude"))
        #expect(normal.usedPercent == 30)
        #expect(normal.remainingPercent == 70)
        #expect(normal.severity == .normal)

        var warnUsage = normalUsage
        warnUsage.contextSize = 150_000 // 75%
        let warn = try #require(ContextWindowMetrics.resolve(usage: warnUsage, sessionModel: nil, flavor: "claude"))
        #expect(warn.severity == .warning)

        var dangerUsage = normalUsage
        dangerUsage.contextSize = 185_000 // 92.5%
        let danger = try #require(ContextWindowMetrics.resolve(usage: dangerUsage, sessionModel: nil, flavor: "claude"))
        #expect(danger.severity == .danger)
    }

    @Test func fallsBackToModelAndFlavorBudgetsWhenExplicitWindowAbsent() throws {
        let usage = LatestUsage(
            inputTokens: 1_000,
            outputTokens: 200,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 95_000,
            contextWindow: nil,
            model: nil,
            timestamp: 1_000
        )
        // Claude opus preset uses 1M - 10k = 990k budget.
        let claude = try #require(ContextWindowMetrics.resolve(usage: usage, sessionModel: "opus", flavor: "claude"))
        #expect(claude.maxContextSize == 990_000)

        // Codex uses 258,400 - 10,000 = 248,400 budget.
        let codex = try #require(ContextWindowMetrics.resolve(usage: usage, sessionModel: "gpt-5", flavor: "codex"))
        #expect(codex.maxContextSize == 248_400)

        // Cursor parses bracketed [context=128k].
        let cursor = try #require(ContextWindowMetrics.resolve(
            usage: usage,
            sessionModel: "claude-4[context=128k]",
            flavor: "cursor"
        ))
        #expect(cursor.maxContextSize == 118_000)
    }

    @Test func formatsTokensAndElapsedDurations() {
        #expect(ContextWindowMetrics.formatTokens(850) == "850")
        #expect(ContextWindowMetrics.formatTokens(45_400) == "45k")
        #expect(ContextWindowMetrics.formatTokens(1_250_000) == "1.2M")
        #expect(ContextWindowMetrics.formatElapsed(sinceMs: 10_000, nowMs: 15_000) == "0:05")
        #expect(ContextWindowMetrics.formatElapsed(sinceMs: 0, nowMs: 75_000) == "1:15")
        #expect(ContextWindowMetrics.formatElapsed(sinceMs: 0, nowMs: 3_665_000) == "1:01:05")
    }

    @Test func combinesStagedAndUnstagedDiffStats() {
        let unstaged = NumstatParser.parse("10\t2\tsrc/a.swift\n4\t1\tsrc/b.swift\n")
        let staged = NumstatParser.parse("5\t0\tsrc/a.swift\n3\t3\tsrc/c.swift\n")
        let combined = SessionGitDiffStats.combine(unstaged: unstaged, staged: staged)
        #expect(combined.insertions == 22)
        #expect(combined.deletions == 6)
        #expect(combined.changedFiles == 3)
        #expect(combined.hasChanges)
    }
}
