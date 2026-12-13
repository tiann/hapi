import Foundation
import HapiClient
import HapiProtocol
#if canImport(MetricKit)
import MetricKit
#endif
import UIKit
import UserNotifications

/// App-level diagnostic aggregator: subscribes to MetricKit hang/crash/hitch
/// diagnostics and assembles a redacted diagnostic report for Settings → Copy
/// Diagnostics without ever leaking tokens, hostnames, or conversation text.
@MainActor
final class DiagnosticsCoordinator: NSObject {
    static let shared = DiagnosticsCoordinator()

    private var started = false
    private(set) var hangCount = 0
    private(set) var crashCount = 0
    private(set) var lastScrollHitchRatio: String?

    private override init() {
        super.init()
    }

    func start() {
        guard !started else { return }
        started = true
        #if canImport(MetricKit)
        MXMetricManager.shared.add(self)
        #endif
    }

    func buildReport(appModel: AppModel, hubInfo: SettingsModel.HubInfoState) -> String {
        let session = appModel.session
        let push = PushCoordinator.shared
        let bundle = Bundle.main
        let short = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        let appVersion = "\(short) (\(build))"

        #if targetEnvironment(macCatalyst)
        let platform = "Mac Catalyst"
        #else
        let platform = UIDevice.current.userInterfaceIdiom == .pad ? "iPadOS" : "iOS"
        #endif
        let osVersion = ProcessInfo.processInfo.operatingSystemVersionString

        let hubHealthStatus: String
        switch hubInfo {
        case .loading:
            hubHealthStatus = "loading"
        case .loaded(let health):
            hubHealthStatus = "\(health.status) (protocol v\(health.protocolVersion))"
        case .failed(let message):
            hubHealthStatus = "unreachable (\(message ?? "unknown"))"
        }

        let sseStateLabel: String
        if let state = session?.connectionState {
            switch state {
            case .idle: sseStateLabel = "idle"
            case .connecting: sseStateLabel = "connecting"
            case .connected: sseStateLabel = "connected"
            case .backoff(let attempt): sseStateLabel = "backoff(attempt=\(attempt))"
            case .suspended: sseStateLabel = "suspended"
            }
        } else {
            sseStateLabel = "none"
        }

        let resumeLabel: String? = session?.lastResumeVerdict.map { verdict in
            switch verdict {
            case .ok: "ok"
            case .gap: "gap"
            }
        }

        let pushAuth: String
        switch push.authorizationStatus {
        case .authorized: pushAuth = "authorized"
        case .provisional: pushAuth = "provisional"
        case .ephemeral: pushAuth = "ephemeral"
        case .denied: pushAuth = "denied"
        case .notDetermined: pushAuth = "notDetermined"
        @unknown default: pushAuth = "unknown"
        }

        let onlineMachines = session?.machineStore.machines.filter(\.active).count ?? 0
        let snapshot = DiagnosticSnapshot(
            appVersion: appVersion,
            osVersion: osVersion,
            platform: platform,
            protocolVersion: ProtocolVersion.supported,
            pairedHubCount: appModel.hubs.count,
            activeHubRedacted: session.map { DiagnosticRedactor.redactHubOrigin($0.hubUrl) },
            hubHealthStatus: hubHealthStatus,
            globalSSEState: sseStateLabel,
            lastResumeVerdict: resumeLabel,
            sessionCount: session?.sessionStore.sessions.count ?? 0,
            onlineMachineCount: onlineMachines,
            activeChatOpen: session?.openChatSessionId != nil,
            activeChatReconnecting: session?.isActiveChatReconnecting ?? false,
            pushAuthorization: pushAuth,
            pushRegisteredHubCount: push.registeredHubs.count,
            pushLastProblem: push.lastRegistrationProblem,
            hangCount: hangCount,
            crashCount: crashCount,
            scrollHitchRatio: lastScrollHitchRatio,
            recentEvents: DiagnosticEventLog.shared.snapshot()
        )
        return snapshot.formattedReport()
    }
}

#if canImport(MetricKit)
extension DiagnosticsCoordinator: MXMetricManagerSubscriber {
    nonisolated func didReceive(_ payloads: [MXDiagnosticPayload]) {
        var hangs = 0
        var crashes = 0
        for payload in payloads {
            hangs += payload.hangDiagnostics?.count ?? 0
            crashes += payload.crashDiagnostics?.count ?? 0
        }
        guard hangs > 0 || crashes > 0 else { return }
        DiagnosticEventLog.shared.record(
            category: "metrickit",
            "Received diagnostics: hangs=\(hangs), crashes=\(crashes)"
        )
        Task { @MainActor in
            self.hangCount += hangs
            self.crashCount += crashes
        }
    }

    nonisolated func didReceive(_ payloads: [MXMetricPayload]) {
        for payload in payloads {
            if let hitch = payload.animationMetrics?.scrollHitchTimeRatio {
                let formatted = String(format: "%.2f ms/s", hitch.value)
                DiagnosticEventLog.shared.record(category: "metrickit", "Scroll hitch ratio: \(formatted)")
                Task { @MainActor in
                    self.lastScrollHitchRatio = formatted
                }
            }
        }
    }
}
#endif
