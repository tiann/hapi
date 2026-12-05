import HapiClient
import HapiUI
import Observation
import OSLog
import SwiftUI
import UIKit
import XCTest
@testable import Hapi
@testable import HapiProtocol

private struct SessionListDisplayProbeResult: Sendable {
    let seconds: Double
    let callbacks: Int
    let callbackFPS: Double
    let intervalP50Ms: Double
    let intervalP95Ms: Double
    let intervalP99Ms: Double
    let maxIntervalMs: Double
    let intervalsOver25Ms: Int
    let intervalsOver50Ms: Int
    let distancePoints: Double
    let offsetUpdateMaxMs: Double

    var jsonObject: [String: Any] {
        [
            "seconds": seconds,
            "callbacks": callbacks,
            "callbackFPS": callbackFPS,
            "intervalP50Ms": intervalP50Ms,
            "intervalP95Ms": intervalP95Ms,
            "intervalP99Ms": intervalP99Ms,
            "maxIntervalMs": maxIntervalMs,
            "intervalsOver25Ms": intervalsOver25Ms,
            "intervalsOver50Ms": intervalsOver50Ms,
            "distancePoints": distancePoints,
            "offsetUpdateMaxMs": offsetUpdateMaxMs,
        ]
    }
}

/// Opt-in, real-vsync diagnostic for the Home session list.
/// No FPS assertion: host load affects Simulator.
/// Run with:
///   TEST_RUNNER_HAPI_SCROLL_PROFILE=1 ios/scripts/test-transcript.sh \
///     -configuration Release ENABLE_TESTABILITY=YES SWIFT_EMIT_LOC_STRINGS=NO \
///     -only-testing:HapiTests/SessionListFrameProfileTests
@MainActor
final class SessionListFrameProfileTests: XCTestCase {
    private struct Harness: View {
        let model: SessionListModel

        var body: some View {
            NavigationStack {
                SessionListView(model: model, onOpenSession: { _ in })
            }
            .hapiTheme(.light)
        }
    }

    private static func makeFixtureSessions(count: Int) -> ([SessionSummary], [Machine]) {
        let machines = (0..<4).map { idx in
            HomeFilterTestData.machine(
                "machine-\(idx)",
                host: "host-\(idx).local",
                name: ["Mac Studio", "MacBook Pro", "Linux DevBox", "Build Runner"][idx]
            )
        }
        let flavors = ["codex", "claude", "gemini", "opencode", "cursor"]
        let projects = [
            "/Users/dev/work/hapi",
            "/Users/dev/work/ios-companion",
            "/Users/dev/work/hub-server",
            "/Users/dev/work/relay",
            "/Users/dev/oss/swift-markdown",
            "/Users/dev/oss/kit-ui",
            "/Users/dev/infra/deploy",
            "/Users/dev/infra/metrics",
            "/Users/dev/mobile/android",
            "/Users/dev/web/dashboard",
            "/Users/dev/docs/guides",
            "/Users/dev/tools/bench",
        ]
        let nowMs = Int(Date().timeIntervalSince1970 * 1000)
        var sessions: [SessionSummary] = []
        sessions.reserveCapacity(count)

        for i in 0..<count {
            let project = projects[i % projects.count]
            let machine = machines[i % machines.count].id
            let flavor = flavors[i % flavors.count]
            let active = i % 3 != 2
            let thinking = active && i % 5 == 0
            let pendingCount = (i % 17 == 0) ? 1 : 0
            let pendingKinds: [PendingRequestKind] = pendingCount > 0 ? (i % 34 == 0 ? [.permission] : [.input]) : []
            let attachedJob: AttachedJob? = (i % 19 == 0)
                ? AttachedJob(
                    key: "job-\(i)",
                    label: "Indexing repo",
                    done: Double((i % 40) + 1),
                    total: 50.0,
                    unit: "files",
                    heartbeatAt: nowMs - 30_000,
                    startedAt: nowMs - 180_000,
                    updatedAt: nowMs - 30_000
                )
                : nil

            var summary = SessionSummary(
                id: "session-\(i)",
                active: active,
                thinking: thinking,
                activeAt: nowMs - i * 15_000,
                updatedAt: nowMs - i * 15_000,
                lastUserMessageAt: nowMs - i * 15_000,
                pinned: i < 4 ? true : nil,
                metadata: SessionSummaryMetadata(
                    name: "Optimize scroll pipeline #\(i)",
                    path: project,
                    machineId: machine,
                    summary: .init(text: "Profiling frame pacing and SwiftUI diffing for task \(i)"),
                    flavor: flavor,
                    worktree: (i % 7 == 0) ? WorktreeMetadata(
                        basePath: project,
                        branch: "feat/scroll-\(i)",
                        name: "wt-\(i)"
                    ) : nil
                ),
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: pendingCount,
                pendingRequestKinds: pendingKinds,
                backgroundTaskCount: (!thinking && active && i % 11 == 0) ? 2 : 0,
                attachedJob: attachedJob
            )
            summary.contentRevision = (i % 4 == 0) ? 3 : 0
            sessions.append(summary)
        }
        return (sessions, machines)
    }

    func testProfileSessionListScrollFrames() async throws {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["HAPI_SCROLL_PROFILE"] == "1",
            "Run explicitly with TEST_RUNNER_HAPI_SCROLL_PROFILE=1; never a CI timing gate."
        )
        let log = OSLog(subsystem: "run.hapi.profile", category: .pointsOfInterest)
        let scenarios = (ProcessInfo.processInfo.environment["HAPI_SESSION_LIST_SCENARIOS"] ?? "static,live-updates")
            .split(separator: ",")
            .map(String.init)

        for scenario in scenarios {
            XCTAssertTrue(["static", "live-updates"].contains(scenario))
            let (fixtureSessions, fixtureMachines) = Self.makeFixtureSessions(count: 300)
            let sessionStore = HomeFilterTestSessions(fixtureSessions)
            let machineStore = HomeFilterTestMachines(fixtureMachines)
            let model = SessionListModel(
                sessionStore: sessionStore,
                machineStore: machineStore,
                lastSeenStore: LastSeenStore(),
                hubUrl: "profile"
            )

            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
            let host = UIHostingController(rootView: Harness(model: model))
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            try await Task.sleep(for: .seconds(1))

            func findScrollView(_ view: UIView) -> UIScrollView? {
                if let collection = view as? UICollectionView { return collection }
                for subview in view.subviews {
                    if let found = findScrollView(subview) { return found }
                }
                return nil
            }
            let scrollView = try XCTUnwrap(findScrollView(host.view))
            let maxOffset = max(0, scrollView.contentSize.height - scrollView.bounds.height)
            XCTAssertGreaterThan(maxOffset, 5_000, "Session list must have enough rows to scroll")

            print("HAPI_SESSION_LIST_PROFILE_SCENARIO \(scenario)")
            for repetition in 1...3 {
                scrollView.contentOffset.y = -scrollView.adjustedContentInset.top
                try await Task.sleep(for: .milliseconds(500))

                let label = "sessions-\(scenario)-\(repetition)"
                let signpost = OSSignpostID(log: log)
                os_signpost(.begin, log: log, name: "SessionList Scroll", signpostID: signpost, "%{public}s", label)
                var previousTick = -1
                let probe = DisplayProbe(scrollView: scrollView, seconds: 5, speed: 1_800) { elapsed in
                    if scenario == "live-updates" {
                        let tick = Int(elapsed * 10)
                        if tick != previousTick {
                            previousTick = tick
                            let target = tick % sessionStore.sessions.count
                            sessionStore.sessions[target].updatedAt += 1000
                            sessionStore.sessions[target].thinking.toggle()
                        }
                    }
                }
                let result = await probe.run()
                os_signpost(.end, log: log, name: "SessionList Scroll", signpostID: signpost)

                var record = result.jsonObject
                record["scenario"] = scenario
                record["repetition"] = repetition
                record["sessions"] = 300
                record["viewportWidth"] = scrollView.bounds.width
                record["viewportHeight"] = scrollView.bounds.height
                record["maximumFramesPerSecond"] = window.screen.maximumFramesPerSecond
                record["os"] = UIDevice.current.systemVersion
                let data = try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
                print("HAPI_SESSION_LIST_FRAME_PROFILE \(String(decoding: data, as: UTF8.self))")
                XCTAssertGreaterThan(result.distancePoints, 3_000, "Probe must actually scroll")
            }
        }
    }

    @MainActor
    private final class DisplayProbe: NSObject {
        let scrollView: UIScrollView
        let seconds: Double
        let speed: Double
        let update: (Double) -> Void
        var link: CADisplayLink?
        var continuation: CheckedContinuation<SessionListDisplayProbeResult, Never>?
        var began: Double?
        var previous: Double?
        var intervals: [Double] = []
        var updateTimes: [Double] = []
        var initialOffset = 0.0
        var totalDistance = 0.0
        var direction = 1.0

        init(scrollView: UIScrollView, seconds: Double, speed: Double, update: @escaping (Double) -> Void) {
            self.scrollView = scrollView
            self.seconds = seconds
            self.speed = speed
            self.update = update
        }

        func run() async -> SessionListDisplayProbeResult {
            await withCheckedContinuation { continuation in
                self.continuation = continuation
                initialOffset = scrollView.contentOffset.y
                let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
                link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
                self.link = link
                link.add(to: .main, forMode: .common)
            }
        }

        @objc func tick(_ link: CADisplayLink) {
            let now = CACurrentMediaTime()
            if began == nil { began = now }
            let elapsed = now - began!
            let dt = previous.map { now - $0 } ?? (1.0 / 60.0)
            if let previous { intervals.append((now - previous) * 1_000) }
            self.previous = now
            if elapsed >= seconds {
                link.invalidate()
                self.link = nil
                let sorted = intervals.sorted()
                func percentile(_ p: Double) -> Double { sorted[min(sorted.count - 1, Int(Double(sorted.count - 1) * p))] }
                let result = SessionListDisplayProbeResult(
                    seconds: elapsed,
                    callbacks: intervals.count,
                    callbackFPS: Double(intervals.count) / elapsed,
                    intervalP50Ms: percentile(0.5),
                    intervalP95Ms: percentile(0.95),
                    intervalP99Ms: percentile(0.99),
                    maxIntervalMs: sorted.last ?? 0,
                    intervalsOver25Ms: intervals.filter { $0 > 25 }.count,
                    intervalsOver50Ms: intervals.filter { $0 > 50 }.count,
                    distancePoints: totalDistance,
                    offsetUpdateMaxMs: updateTimes.max() ?? 0
                )
                continuation?.resume(returning: result)
                continuation = nil
                return
            }
            let minY = -scrollView.adjustedContentInset.top
            let maxY = max(minY, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
            let step = speed * dt * direction
            var nextY = scrollView.contentOffset.y + step
            if nextY >= maxY {
                nextY = maxY
                direction = -1.0
            } else if nextY <= minY {
                nextY = minY
                direction = 1.0
            }
            totalDistance += abs(nextY - scrollView.contentOffset.y)
            scrollView.contentOffset.y = nextY
            update(elapsed)
            updateTimes.append((CACurrentMediaTime() - now) * 1_000)
        }
    }
}
