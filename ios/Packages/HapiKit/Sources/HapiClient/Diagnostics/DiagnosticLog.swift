#if canImport(CryptoKit)
import CryptoKit
#endif
import Foundation
#if canImport(OSLog)
import OSLog
#endif

// MARK: - Secret & origin redaction

/// Redacts credentials, tokens, pairing URLs, and private hostnames before any
/// diagnostic text leaves the app. Pure Foundation so it builds and tests on
/// Linux as well as Darwin.
public enum DiagnosticRedactor {
    private static let patterns: [(regex: NSRegularExpression, replacement: String)] = [
        // Pairing deep links carry the access token in their query or fragment.
        (try! NSRegularExpression(pattern: #"hapicompanion://[^\s"'<>]+"#, options: .caseInsensitive),
         "hapicompanion://[REDACTED]"),
        // Standard JWTs (header.payload.signature).
        (try! NSRegularExpression(pattern: #"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"#),
         "[REDACTED_JWT]"),
        // Bearer / authorization headers.
        (try! NSRegularExpression(pattern: #"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+"#),
         "Bearer [REDACTED]"),
        // Query or fragment parameters carrying credentials.
        (try! NSRegularExpression(pattern: #"(?i)\b(token|code|passkeySession|secret|password|pushKey|apiKey|authorization)=[^&\s#"'<>]+"#),
         "$1=[REDACTED]"),
    ]

    /// Scrubs secrets from arbitrary error or log text.
    public static func redact(_ text: String) -> String {
        var result = text
        for entry in patterns {
            let range = NSRange(result.startIndex..<result.endIndex, in: result)
            result = entry.regex.stringByReplacingMatches(
                in: result,
                range: range,
                withTemplate: entry.replacement
            )
        }
        return result
    }

    /// Replaces a hub's private hostname/IP with a stable short hash tag while
    /// preserving the scheme and non-default port so multiple hubs stay
    /// distinguishable without revealing domains or addresses.
    public static func redactHubOrigin(_ raw: String) -> String {
        guard let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty else {
            return "[redacted-hub]"
        }
        let tag = shortHash(host.lowercased())
        if let port = components.port {
            return "\(scheme)://hub-\(tag):\(port)"
        }
        return "\(scheme)://hub-\(tag)"
    }

    private static func shortHash(_ input: String) -> String {
        #if canImport(CryptoKit)
        let digest = SHA256.hash(data: Data(input.utf8))
        return String(digest.prefix(3).map { String(format: "%02x", $0) }.joined())
        #else
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in input.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return String(format: "%06llx", hash & 0xFF_FFFF)
        #endif
    }
}

// MARK: - Bounded in-memory diagnostic ring buffer

/// Thread-safe, fixed-capacity ring buffer of scrubbed operational events
/// (SSE transitions, reconnects, push errors, MetricKit hang notices).
/// Never stores message bodies, code, or credentials.
public final class DiagnosticEventLog: @unchecked Sendable {
    public struct Entry: Equatable, Sendable {
        public let timestamp: Date
        public let category: String
        public let message: String

        public init(timestamp: Date, category: String, message: String) {
            self.timestamp = timestamp
            self.category = category
            self.message = message
        }
    }

    public static let shared = DiagnosticEventLog()
    public static let defaultCapacity = 50
    private static let maxMessageLength = 200

    private let lock = NSLock()
    private let capacity: Int
    private var entries: [Entry] = []

    public init(capacity: Int = DiagnosticEventLog.defaultCapacity) {
        self.capacity = max(1, capacity)
    }

    public func record(category: String, _ message: String, at timestamp: Date = Date()) {
        let scrubbed = DiagnosticRedactor.redact(message)
        let bounded = scrubbed.count > Self.maxMessageLength
            ? String(scrubbed.prefix(Self.maxMessageLength)) + "…"
            : scrubbed
        let entry = Entry(timestamp: timestamp, category: category, message: bounded)
        lock.withLock {
            entries.append(entry)
            if entries.count > capacity {
                entries.removeFirst(entries.count - capacity)
            }
        }
    }

    public func snapshot() -> [Entry] {
        lock.withLock { entries }
    }

    public func clear() {
        lock.withLock { entries.removeAll() }
    }
}

// MARK: - Redacted diagnostic report

public struct DiagnosticSnapshot: Equatable, Sendable {
    public var generatedAt: Date
    public var appVersion: String
    public var osVersion: String
    public var platform: String
    public var protocolVersion: Int
    public var pairedHubCount: Int
    public var activeHubRedacted: String?
    public var hubHealthStatus: String
    public var globalSSEState: String
    public var lastResumeVerdict: String?
    public var sessionCount: Int
    public var onlineMachineCount: Int
    public var activeChatOpen: Bool
    public var activeChatReconnecting: Bool
    public var pushAuthorization: String
    public var pushRegisteredHubCount: Int
    public var pushLastProblem: String?
    public var hangCount: Int
    public var crashCount: Int
    public var scrollHitchRatio: String?
    public var recentEvents: [DiagnosticEventLog.Entry]

    public init(
        generatedAt: Date = Date(),
        appVersion: String,
        osVersion: String,
        platform: String,
        protocolVersion: Int,
        pairedHubCount: Int,
        activeHubRedacted: String?,
        hubHealthStatus: String,
        globalSSEState: String,
        lastResumeVerdict: String?,
        sessionCount: Int,
        onlineMachineCount: Int,
        activeChatOpen: Bool,
        activeChatReconnecting: Bool,
        pushAuthorization: String,
        pushRegisteredHubCount: Int,
        pushLastProblem: String?,
        hangCount: Int = 0,
        crashCount: Int = 0,
        scrollHitchRatio: String? = nil,
        recentEvents: [DiagnosticEventLog.Entry] = []
    ) {
        self.generatedAt = generatedAt
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.platform = platform
        self.protocolVersion = protocolVersion
        self.pairedHubCount = pairedHubCount
        self.activeHubRedacted = activeHubRedacted
        self.hubHealthStatus = hubHealthStatus
        self.globalSSEState = globalSSEState
        self.lastResumeVerdict = lastResumeVerdict
        self.sessionCount = sessionCount
        self.onlineMachineCount = onlineMachineCount
        self.activeChatOpen = activeChatOpen
        self.activeChatReconnecting = activeChatReconnecting
        self.pushAuthorization = pushAuthorization
        self.pushRegisteredHubCount = pushRegisteredHubCount
        self.pushLastProblem = pushLastProblem
        self.hangCount = hangCount
        self.crashCount = crashCount
        self.scrollHitchRatio = scrollHitchRatio
        self.recentEvents = recentEvents
    }

    public func formattedReport() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]

        var lines: [String] = [
            "HAPI Diagnostics (Redacted)",
            "Generated: \(formatter.string(from: generatedAt))",
            "App: \(appVersion) · \(platform) \(osVersion) · protocol v\(protocolVersion)",
            "",
            "Connection",
            "- Paired hubs: \(pairedHubCount)",
            "- Active hub: \(activeHubRedacted ?? "none")",
            "- Hub health: \(DiagnosticRedactor.redact(hubHealthStatus))",
            "- Global SSE: \(globalSSEState) (last resume: \(lastResumeVerdict ?? "none"))",
            "- Sessions: \(sessionCount) · Online machines: \(onlineMachineCount)",
            "- Open chat: \(activeChatOpen ? (activeChatReconnecting ? "open (reconnecting)" : "open") : "none")",
            "",
            "Push",
            "- Authorization: \(pushAuthorization)",
            "- Registered hubs: \(pushRegisteredHubCount) / \(pairedHubCount)",
        ]
        if let problem = pushLastProblem, !problem.isEmpty {
            lines.append("- Last problem: \(DiagnosticRedactor.redact(problem))")
        }
        lines.append("")
        lines.append("MetricKit")
        lines.append("- Hangs recorded: \(hangCount) · Crashes recorded: \(crashCount)")
        if let hitch = scrollHitchRatio {
            lines.append("- Scroll hitch ratio: \(hitch)")
        }
        if !recentEvents.isEmpty {
            lines.append("")
            lines.append("Recent events (\(recentEvents.count))")
            for entry in recentEvents {
                lines.append("[\(formatter.string(from: entry.timestamp))] [\(entry.category)] \(DiagnosticRedactor.redact(entry.message))")
            }
        }
        return lines.joined(separator: "\n")
    }
}

// MARK: - Lightweight OSSignposter wrapper (no-op on Linux)

public enum HapiSignpost {
    #if canImport(OSLog)
    private static let signposter = OSSignposter(subsystem: "run.hapi.companion", category: "perf")

    public struct IntervalToken: @unchecked Sendable {
        fileprivate let name: StaticString
        fileprivate let state: OSSignpostIntervalState
    }

    public static func begin(_ name: StaticString) -> IntervalToken {
        let id = signposter.makeSignpostID()
        let state = signposter.beginInterval(name, id: id)
        return IntervalToken(name: name, state: state)
    }

    public static func end(_ token: IntervalToken) {
        signposter.endInterval(token.name, token.state)
    }
    #else
    public struct IntervalToken: Sendable {}

    public static func begin(_ name: StaticString) -> IntervalToken {
        IntervalToken()
    }

    public static func end(_ token: IntervalToken) {}
    #endif
}
