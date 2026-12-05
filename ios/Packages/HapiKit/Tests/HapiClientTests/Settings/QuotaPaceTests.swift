import Foundation
import HapiClient
import Testing

@Suite("QuotaPace")
struct QuotaPaceTests {
    @Test func infersCommonWindowDurations() {
        #expect(QuotaPace.inferWindowSeconds(window: "5h") == 18_000)
        #expect(QuotaPace.inferWindowSeconds(window: "weekly") == 604_800)
        #expect(QuotaPace.inferWindowSeconds(window: "24h") == 86_400)
        #expect(QuotaPace.inferWindowSeconds(window: "30m") == 1_800)
        #expect(QuotaPace.inferWindowSeconds(window: nil, id: "claude-five_hour", label: "Current session") == 18_000)
        #expect(QuotaPace.inferWindowSeconds(window: nil, id: "claude-seven_day", label: "Weekly") == 604_800)
        #expect(QuotaPace.inferWindowSeconds(window: nil, id: "x", label: "3d window") == 259_200)
        #expect(QuotaPace.inferWindowSeconds(window: nil, id: "unknown", label: "Rate limit") == nil)
    }

    @Test func evaluatesOnTrackTightRunsOutAndReached() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let fiveHours: TimeInterval = 5 * 3_600

        // Halfway through 5h window (2.5h elapsed, 2.5h left)
        let reset = now.addingTimeInterval(2.5 * 3_600)

        #expect(QuotaPace.evaluate(usedPercent: 30, resetDate: reset, windowSeconds: fiveHours, now: now) == .onTrack)
        #expect(QuotaPace.evaluate(usedPercent: 46, resetDate: reset, windowSeconds: fiveHours, now: now) == .tight)
        #expect(QuotaPace.evaluate(usedPercent: 100, resetDate: reset, windowSeconds: fiveHours, now: now) == .reached)

        // 75% used in 2.5h -> remaining 25% lasts 2.5h / 3 = 50 minutes
        let fastPace = QuotaPace.evaluate(usedPercent: 75, resetDate: reset, windowSeconds: fiveHours, now: now)
        if case .runsOut(let projected) = fastPace {
            #expect(abs(projected.timeIntervalSince(now) - 3_000) < 1)
        } else {
            Issue.record("Expected .runsOut, got \(fastPace)")
        }
    }

    @Test func suppressesNoisyEarlyWindowEstimates() {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let fiveHours: TimeInterval = 5 * 3_600
        // Only 30 seconds into a 5h window (minimumElapsed is 180s)
        let reset = now.addingTimeInterval(fiveHours - 30)
        #expect(QuotaPace.evaluate(usedPercent: 10, resetDate: reset, windowSeconds: fiveHours, now: now) == .unknown)
        // Reset already passed
        #expect(QuotaPace.evaluate(usedPercent: 50, resetDate: now.addingTimeInterval(-10), windowSeconds: fiveHours, now: now) == .unknown)
    }
}
