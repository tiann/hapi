import Foundation
import HapiClient
import Testing

@Suite("Diagnostics")
struct DiagnosticsTests {
    @Test func redactorScrubsTokensJWTsLinksAndHubOrigins() {
        let jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJucyI6ImRlZmF1bHQifQ.signature_token_12345"
        let raw = """
        Failed hapicompanion://bind?hub=https://my.secret.dev&code=supersecret
        Authorization: Bearer tok_abcdef123456
        jwt=\(jwt)
        https://app.hapi.run/?hub=https://my.secret.dev&token=secret99&pushKey=abc123
        """
        let scrubbed = DiagnosticRedactor.redact(raw)
        #expect(!scrubbed.contains("supersecret"))
        #expect(!scrubbed.contains("tok_abcdef123456"))
        #expect(!scrubbed.contains(jwt))
        #expect(!scrubbed.contains("secret99"))
        #expect(!scrubbed.contains("abc123"))
        #expect(scrubbed.contains("hapicompanion://[REDACTED]"))
        #expect(scrubbed.contains("Bearer [REDACTED]"))
        #expect(scrubbed.contains("[REDACTED_JWT]"))
        #expect(scrubbed.contains("token=[REDACTED]"))
        #expect(scrubbed.contains("pushKey=[REDACTED]"))

        let originA = DiagnosticRedactor.redactHubOrigin("https://private.internal.example:3006")
        let originB = DiagnosticRedactor.redactHubOrigin("https://other.internal.example")
        #expect(!originA.contains("private.internal.example"))
        #expect(originA.hasPrefix("https://hub-"))
        #expect(originA.hasSuffix(":3006"))
        #expect(originA != originB)
    }

    @Test func ringBufferEnforcesCapacityAndScrubsEntries() {
        let log = DiagnosticEventLog(capacity: 3)
        for index in 0..<5 {
            log.record(category: "sse", "event-\(index) token=secret\(index)")
        }
        let entries = log.snapshot()
        #expect(entries.count == 3)
        #expect(entries.map(\.message) == [
            "event-2 token=[REDACTED]",
            "event-3 token=[REDACTED]",
            "event-4 token=[REDACTED]",
        ])
    }

    @Test func formattedReportIncludesKeySectionsWithoutLeakingSecrets() {
        let snapshot = DiagnosticSnapshot(
            generatedAt: Date(timeIntervalSince1970: 1_700_000_000),
            appVersion: "1.2.3 (45)",
            osVersion: "iOS 18.5",
            platform: "iOS",
            protocolVersion: 1,
            pairedHubCount: 2,
            activeHubRedacted: DiagnosticRedactor.redactHubOrigin("https://secret.home.arpa"),
            hubHealthStatus: "ok (protocol v1)",
            globalSSEState: "connected",
            lastResumeVerdict: "ok",
            sessionCount: 12,
            onlineMachineCount: 2,
            activeChatOpen: true,
            activeChatReconnecting: false,
            pushAuthorization: "authorized",
            pushRegisteredHubCount: 2,
            pushLastProblem: "Failed with token=leakme",
            hangCount: 1,
            crashCount: 0,
            scrollHitchRatio: "1.25 ms/s",
            recentEvents: [
                .init(timestamp: Date(timeIntervalSince1970: 1_700_000_000), category: "sse", message: "Connected scope=global resume=ok")
            ]
        )
        let report = snapshot.formattedReport()
        #expect(report.contains("HAPI Diagnostics (Redacted)"))
        #expect(report.contains("App: 1.2.3 (45) · iOS iOS 18.5 · protocol v1"))
        #expect(report.contains("Hangs recorded: 1 · Crashes recorded: 0"))
        #expect(report.contains("Scroll hitch ratio: 1.25 ms/s"))
        #expect(!report.contains("secret.home.arpa"))
        #expect(!report.contains("leakme"))
        #expect(report.contains("token=[REDACTED]"))
    }
}
