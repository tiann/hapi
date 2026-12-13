import HapiClient
import HapiProtocol
import HapiUI
import Observation
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

/// Real list/menu/summary components over observable, non-networked stores.
/// The test navigation shell has no pairing, push coordinator or live sessions.
@MainActor
final class HomeFilterPresentationTests: XCTestCase {
    @Observable
    fileprivate final class Navigation {
        var path: [String] = []
        @ObservationIgnored var visibleSession: String?
    }

    private struct Harness: View {
        let model: SessionListModel
        let navigation: Navigation
        var theme: HapiTheme = .light
        var size: DynamicTypeSize = .large
        var locale = Locale(identifier: "en")

        var body: some View {
            @Bindable var navigation = navigation
            NavigationStack(path: $navigation.path) {
                VStack(spacing: 0) {
                    SessionConnectionNotice(state: .connected, showsCachedSessions: false)
                    SessionListView(model: model) { navigation.path.append($0) }
                }
                .navigationTitle("Sessions")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {} label: {
                            Label("Settings", systemImage: "gearshape").frame(minWidth: 44, minHeight: 44)
                        }
                    }
                    // New Session sits beside the bottom search field, which
                    // this harness does not render.
                    if model.showsFilterMenu {
                        ToolbarItem(placement: .topBarTrailing) { SessionFilterMenu(model: model) }
                    }
                }
                .navigationDestination(for: String.self) { id in
                    Text(verbatim: id)
                        .onAppear { navigation.visibleSession = id }
                        .onDisappear { navigation.visibleSession = nil }
                }
            }
            .hapiTypography()
            .hapiTheme(theme)
            .environment(\.dynamicTypeSize, size)
            .environment(\.locale, locale)
            .environment(\.colorScheme, theme.isDark ? .dark : .light)
            .preferredColorScheme(theme.isDark ? .dark : .light)
        }
    }

    func testFilteringResetsScrollButLiveUpdatesAndChatReturnPreserveIt() async throws {
        let sessions = HomeFilterTestSessions((0..<100).map {
            HomeFilterTestData.summary("session-\($0)", machine: $0.isMultiple(of: 2) ? "mac" : "debian")
        })
        let model = HomeFilterTestData.model(sessions: sessions)
        let navigation = Navigation()
        let window = try makeWindow(Harness(model: model, navigation: navigation), width: 402)
        defer { window.isHidden = true }
        try await settle()
        let list = try XCTUnwrap(findCollection(window))
        list.setContentOffset(CGPoint(x: 0, y: 600), animated: false)
        try await settle()
        let offset = list.contentOffset.y
        sessions.sessions[99].updatedAt += 1
        try await settle()
        XCTAssertTrue(findCollection(window) === list)
        XCTAssertEqual(list.contentOffset.y, offset, accuracy: 1)
        XCTAssertEqual(sessions.refreshCount, 1)

        model.selectMachine("mac")
        try await settle()
        let filtered = try XCTUnwrap(findCollection(window))
        XCTAssertEqual(filtered.contentOffset.y, -filtered.adjustedContentInset.top, accuracy: 1)
        XCTAssertEqual(model.rows.count, 50)
        XCTAssertEqual(sessions.refreshCount, 1, "Filtering must not fetch or subscribe again")
        filtered.setContentOffset(CGPoint(x: 0, y: 450), animated: false)
        try await settle()
        let filteredOffset = filtered.contentOffset.y
        navigation.path.append("session-20")
        try await waitForSessionListNavigation(in: window) { navigation.visibleSession == "session-20" }
        navigation.path.removeAll()
        try await waitForSessionListNavigation(in: window) {
            navigation.visibleSession == nil && self.findCollection(window)?.window === window
        }
        XCTAssertEqual(model.activeMachineFilter, "mac")
        let returned = try XCTUnwrap(findCollection(window))
        XCTAssertEqual(returned.contentOffset.y, filteredOffset, accuracy: 1)

        model.clearFilters()
        try await settle()
        let all = try XCTUnwrap(findCollection(window))
        XCTAssertEqual(all.contentOffset.y, -all.adjustedContentInset.top, accuracy: 1)
        XCTAssertEqual(model.rows.count, 100)
    }

    func testSessionRemovalReconcilesSelectionWithoutResurrectingIt() async throws {
        let mac = HomeFilterTestData.summary("a", machine: "mac")
        let sessions = HomeFilterTestSessions([mac, HomeFilterTestData.summary("b", machine: "debian")])
        let model = HomeFilterTestData.model(sessions: sessions)
        let window = try makeWindow(Harness(model: model, navigation: Navigation()), width: 390)
        defer { window.isHidden = true }
        try await settle()
        model.selectMachine("mac")
        try await settle()
        sessions.sessions.removeAll { $0.id == "a" }
        try await settle()
        XCTAssertFalse(model.filters.isActive, "The view must reconcile session-store changes")
        XCTAssertFalse(model.showsMachineFilter)
        sessions.sessions.append(mac)
        try await settle()
        XCTAssertNil(model.activeMachineFilter)
        XCTAssertTrue(model.showsMachineFilter)
    }

    func testNativeListRowsKeepOnlyTitleAndProjectStatus() async throws {
        let sessions = HomeFilterTestSessions((0..<3).map { index in
            var summary = HomeFilterTestData.summary("row-\(index)", machine: nil)
            summary.metadata?.summary = .init(text: "A short preview")
            summary.pendingRequestsCount = index == 2 ? 0 : 1
            summary.pendingRequestKinds = [.input]
            summary.thinking = index == 2
            if index > 0 { summary.todoProgress = .init(completed: 3, total: 5) }
            return summary
        })
        let model = HomeFilterTestData.model(sessions: sessions)
        let window = try makeWindow(Harness(model: model, navigation: Navigation()), width: 390)
        defer { window.isHidden = true }
        try await settle()
        let list = try XCTUnwrap(findCollection(window))
        let heights = try (0..<3).map { index in
            try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: index, section: 0))).size.height
        }
        XCTAssertGreaterThanOrEqual(heights[0], 60)
        XCTAssertLessThanOrEqual(heights[0], 70, "Two readable lines, with breathing room")
        XCTAssertEqual(heights[0], heights[1], accuracy: 1, "Source progress must not add visible content")
        XCTAssertEqual(heights[0], heights[2], accuracy: 1, "Activity shares the same quiet secondary line")
    }

    func testHomeLayoutSpecimens() async throws {
        let now = Int(Date.now.timeIntervalSince1970 * 1_000)
        let sessions = HomeFilterTestSessions((0..<6).map {
            var row = HomeFilterTestData.summary("session-\($0)", machine: $0.isMultiple(of: 2) ? "mac" : "debian")
            let sample = $0 % 6
            row.metadata?.name = ["优化 iOS 首页", "Review database migration", "确认发布方案与执行权限",
                                  "修复通知同步", "补齐离线恢复与回归测试",
                                  "排查后台任务重试问题"][sample]
            row.metadata?.flavor = sample.isMultiple(of: 2) ? "codex" : "claude"
            row.metadata?.summary = .init(text: "已补齐重连逻辑和测试 · Recovery checks are ready")
            row.updatedAt = now - [0, 59 * 60_000, 2 * 3_600_000, 4 * 3_600_000, 2 * 86_400_000, 330 * 86_400_000][sample]
            row.pendingRequestsCount = [1, 2, 7, 0, 0, 1][sample]
            row.pendingRequestKinds = sample == 1 ? [.permission] : (sample == 2 ? [.input, .permission] : [.input])
            row.thinking = sample == 0 || sample == 3
            // One mark per presence: working, waiting, background, stopped,
            // plus an attached job's progress line.
            row.backgroundTaskCount = sample == 4 ? 2 : 0
            if sample == 2 {
                row.attachedJob = AttachedJob(key: "import", label: "导入历史会话", done: 1_284, total: 3_000,
                                              heartbeatAt: now, startedAt: now - 3 * 3_600_000, updatedAt: now)
            }
            row.active = sample != 5
            if sample == 0 || sample == 3 || sample == 4 {
                row.todoProgress = .init(completed: sample == 4 ? 5 : 3, total: 5)
            }
            return row
        })
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac", host: "MacBook Pro"),
            HomeFilterTestData.machine("debian", host: "debian"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)
        let cases: [(String, HapiTheme, DynamicTypeSize, CGFloat)] = [
            ("light", .light, .large, 402), ("dark", .dark, .large, 402),
            ("compact", .light, .large, 320), ("large-text", .light, .accessibility3, 390),
            ("wide", .light, .large, 768), ("oled", .oled, .large, 390),
            ("chinese", .light, .large, 390),
        ]
        for (name, theme, size, width) in cases {
            model.clearFilters()
            machines.machines[0].metadata?.displayName = name == "compact" || name == "large-text"
                ? "MacBook Pro · 上海开发环境 · very-long-machine-name.example.com" : nil
            let locale = Locale(identifier: name == "chinese" || name == "large-text" ? "zh-Hans" : "en")
            let window = try makeWindow(Harness(model: model, navigation: Navigation(), theme: theme, size: size, locale: locale), width: width)
            defer { window.isHidden = true }
            try await settle()
            // After the first-refresh baseline, mix read and unread rows.
            for index in [0, 2, 4] { sessions.sessions[index].updatedAt += 1 }
            try await settle()
            let all = try XCTUnwrap(findCollection(window))
            let allTop = try firstRowTop(all, in: window)
            try capture(window, name: "\(name)-all")
            model.selectMachine("mac")
            try await settle()
            let filtered = try XCTUnwrap(findCollection(window))
            let filteredTop = try firstRowTop(filtered, in: window)
            XCTAssertGreaterThanOrEqual(filteredTop - allTop, 43, "Applied summary has a 44pt clear target")
            XCTAssertLessThanOrEqual(filtered.frame.width, width + 1)
            XCTAssertEqual(model.rows.count, 3)
            try capture(window, name: "\(name)-filtered")
        }
    }

    /// Folded and open groups under a project header: a folded leader rolls
    /// member unread onto its title, an open one shows only its member count.
    func testGroupLayoutSpecimens() async throws {
        let suite = "home-group-specimens-\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Int(Date.now.timeIntervalSince1970 * 1_000)
        func session(_ id: String, _ name: String, flavor: String = "claude", path: String = "/work/neo-twoyi",
                     leader: String? = nil, worktree: String? = nil, minutesAgo: Int,
                     thinking: Bool = false, waiting: Bool = false) -> SessionSummary {
            var row = HomeFilterTestData.summary(id, machine: "mac")
            row.metadata?.name = name
            row.metadata?.flavor = flavor
            row.metadata?.path = worktree.map { "/work/neo-twoyi-wt/\($0)" } ?? path
            row.metadata?.groupLeaderId = leader
            row.metadata?.worktree = worktree.map { WorktreeMetadata(basePath: path, branch: $0, name: $0) }
            row.updatedAt = now - minutesAgo * 60_000
            row.thinking = thinking
            row.pendingRequestsCount = waiting ? 1 : 0
            row.pendingRequestKinds = waiting ? [.permission] : []
            // Unseen content: members of both groups have unread replies.
            row.contentRevision = ["f1", "f2", "f3", "o1", "o2"].contains(id) ? 2 : nil
            return row
        }
        let sessions = HomeFilterTestSessions([
            session("folded", "silike: 对齐 UIKit/SwiftUI 外观与 iOS 规范", minutesAgo: 0),
            session("f1", "Audit tab bar", leader: "folded", worktree: "1203-a1", minutesAgo: 1, waiting: true),
            session("f2", "Port toolbar", leader: "folded", worktree: "1203-a2", minutesAgo: 2, thinking: true),
            session("f3", "Fix list insets", leader: "folded", worktree: "1203-a3", minutesAgo: 3, thinking: true),
            session("f4", "Check sheets", leader: "folded", worktree: "1203-a4", minutesAgo: 4, thinking: true),
            session("plain", "湘办通闪退：/proc/maps 中 exec 映射", minutesAgo: 26),
            session("asking", "分析 Web 版在 Safari 的启动失败", flavor: "codex", minutesAgo: 27, waiting: true),
            session("open", "调研：用户态网络栈（web 联网 + iOS）", minutesAgo: 46),
            session("o1", "Finish Android VpnService support", leader: "open", worktree: "1203-198f",
                    minutesAgo: 46, thinking: true),
            session("o2", "Build the numbered iOS VpnService", flavor: "codex", path: "/work/ios-twoyi-13",
                    leader: "open", minutesAgo: 60),
            session("o3", "Review and validate work/net-m", flavor: "codex", leader: "open", worktree: "1203-b7be",
                    minutesAgo: 4),
        ])
        let model = SessionListModel(
            sessionStore: sessions,
            machineStore: HomeFilterTestMachines([HomeFilterTestData.machine("mac", host: "mac")]),
            lastSeenStore: LastSeenStore(),
            openGroupStore: SessionGroupOpenStore(scope: "test", defaults: defaults),
            hubUrl: "test"
        )
        model.toggleMemberList(leaderId: "open", currentlyOpen: false)
        let folded = try XCTUnwrap(model.listSnapshot.recentItems.lazy.compactMap { item -> SessionGroupSummaryUI? in
            if case .session(let row, let group, _) = item, row.id == "folded" { return group }
            return nil
        }.first)
        XCTAssertEqual(folded.status, SessionGroupStatus(waiting: 1, working: 3, unread: 3))
        for (name, theme) in [("groups-dark", HapiTheme.dark), ("groups-light", HapiTheme.light)] {
            let window = try makeWindow(Harness(model: model, navigation: Navigation(), theme: theme), width: 402)
            defer { window.isHidden = true }
            try await settle()
            XCTAssertNotNil(findCollection(window))
            try capture(window, name: name)
        }
    }

    private func makeWindow<V: View>(_ view: V, width: CGFloat) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: width, height: 874)
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        return window
    }

    private func findCollection(_ view: UIView) -> UICollectionView? {
        if let list = view as? UICollectionView { return list }
        return view.subviews.firstMatchResult(findCollection)
    }

    private func firstRowTop(_ list: UICollectionView, in window: UIWindow) throws -> CGFloat {
        let row = try XCTUnwrap(list.layoutAttributesForItem(at: IndexPath(item: 0, section: 0)))
        return list.convert(row.frame, to: window).minY
    }

    private func settle() async throws {
        try await Task.sleep(for: .milliseconds(350))
    }

    private func capture(_ window: UIWindow, name: String) throws {
        guard let path = ProcessInfo.processInfo.environment["HAPI_HOME_CAPTURE"] else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("\(name).png"))
    }
}

// A path change can finish before UIKit has attached the incoming view.
// Wait for the actual destination and transition, never for the expected offset.
@MainActor
func waitForSessionListNavigation(
    in window: UIWindow, file: StaticString = #filePath, line: UInt = #line, shown: () -> Bool
) async throws {
    func transitioning(_ controller: UIViewController) -> Bool {
        guard controller.viewIfLoaded?.window === window else { return false }
        return controller.transitionCoordinator != nil || controller.children.contains { transitioning($0) }
    }
    let root = try XCTUnwrap(window.rootViewController, file: file, line: line)
    let clock = ContinuousClock()
    let start = clock.now
    let deadline = start.advanced(by: .seconds(3))
    while !shown() || transitioning(root) {
        guard clock.now < deadline else {
            XCTFail("Home navigation did not finish. Destination shown: \(shown()), transitioning: \(transitioning(root))",
                    file: file, line: line)
            return
        }
        try await Task.sleep(for: .milliseconds(20))
    }
    if start.duration(to: clock.now) > .milliseconds(600) {
        print("Session list navigation took over 600 ms at \(file):\(line)")
    }
}
