import Foundation
import HapiProtocol

/// Projected consumption pace for a rate-limit quota window (modeled on
/// linear burn-rate extrapolation once enough of the window has elapsed).
public enum QuotaPace: Equatable, Sendable {
    case unknown
    case onTrack
    case tight
    case runsOut(Date)
    case reached

    /// Infer a quota window's total duration in seconds from the hub-provided
    /// `window` token (e.g. `"5h"`, `"weekly"`, `"24h"`, `"7d"`), falling back
    /// to the bucket `id` or human `label`.
    public static func inferWindowSeconds(window: String?, id: String = "", label: String = "") -> TimeInterval? {
        for candidate in [window, id, label] {
            guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  !raw.isEmpty else {
                continue
            }
            if let seconds = parseDurationToken(raw) {
                return seconds
            }
        }
        return nil
    }

    /// Evaluate the burn-rate pace for a quota bucket as of `now`.
    public static func evaluate(
        usedPercent: Double,
        resetDate: Date?,
        windowSeconds: TimeInterval?,
        now: Date = Date()
    ) -> QuotaPace {
        guard usedPercent.isFinite else { return .unknown }
        if usedPercent >= 100 { return .reached }
        guard usedPercent > 0,
              let resetDate,
              let windowSeconds,
              windowSeconds > 0 else {
            return .unknown
        }

        let remainingSeconds = resetDate.timeIntervalSince(now)
        guard remainingSeconds > 0 else { return .unknown }

        let elapsed = windowSeconds - remainingSeconds
        // Wait for a minimal sample (at least 60s, up to 1% of the window capped at 1h)
        // so early bursts don't produce noisy projections.
        let minimumElapsed = max(60, min(windowSeconds * 0.01, 3_600))
        guard elapsed >= minimumElapsed, elapsed < windowSeconds else {
            return .unknown
        }

        let projectedAtReset = (usedPercent / elapsed) * windowSeconds
        if projectedAtReset > 100 {
            let secondsUntilEmpty = ((100 - usedPercent) / usedPercent) * elapsed
            guard secondsUntilEmpty.isFinite, secondsUntilEmpty > 0 else { return .reached }
            let runsOutAt = now.addingTimeInterval(secondsUntilEmpty)
            if runsOutAt < resetDate {
                return .runsOut(runsOutAt)
            }
        }
        return projectedAtReset >= 90 ? .tight : .onTrack
    }

    /// Convenience wrapper over `UsageQuotasResponse.Bucket`.
    public static func evaluate(_ bucket: UsageQuotasResponse.Bucket, now: Date = Date()) -> QuotaPace {
        let duration = inferWindowSeconds(window: bucket.window, id: bucket.id, label: bucket.label)
        return evaluate(
            usedPercent: bucket.usedPercent,
            resetDate: bucket.resetDate,
            windowSeconds: duration,
            now: now
        )
    }

    private static func parseDurationToken(_ text: String) -> TimeInterval? {
        if text.contains("five_hour") || text.contains("5-hour") || text.contains("5 hour") {
            return 5 * 3_600
        }
        if text.contains("seven_day") || text.contains("7-day") || text.contains("7 day") || text.contains("weekly") {
            return 7 * 86_400
        }
        if text.contains("daily") || text.contains("1-day") || text.contains("1 day") {
            return 86_400
        }
        if text.contains("monthly") || text.contains("30-day") || text.contains("30 day") {
            return 30 * 86_400
        }
        if text.contains("hourly") {
            return 3_600
        }

        let pattern = #"(?:^|[^a-z0-9])(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|week|weeks)(?:$|[^a-z0-9])"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..<text.endIndex, in: text)),
              let countRange = Range(match.range(at: 1), in: text),
              let unitRange = Range(match.range(at: 2), in: text),
              let value = Double(text[countRange]),
              value > 0 else {
            return nil
        }

        let unit = text[unitRange]
        if unit.hasPrefix("m") { return value * 60 }
        if unit.hasPrefix("h") { return value * 3_600 }
        if unit.hasPrefix("d") { return value * 86_400 }
        if unit.hasPrefix("w") { return value * 7 * 86_400 }
        return nil
    }
}
