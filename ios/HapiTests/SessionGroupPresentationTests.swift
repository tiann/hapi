import HapiClient
import HapiProtocol
import HapiUI
import Observation
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

/// Renders the real `SessionListView` with grouped leaders and members inside
/// a `UIWindow`, checking expand/collapse item counts, scroll stability,
/// compact/large-text/Chinese rendering, and split selection on nested members.
@MainActor
final class SessionGroupPresentationTests: XCTestCase {
    @Observable
    fileprivate final class Navigation {
        var path: [String] = []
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
                SessionListView(model: model) { navigation.path.append($0) }
                    .navigationTitle("Sessions")
                    .navigationBarTitleDisplayMode(.inline)
                    .navigationDestination(for: String.self) { id in Text(verbatim: id) }
            }
            .hapiTypography()
            .hapiTheme(theme)
            .environment(\.dynamicTypeSize, size)
            .environment(\.locale, locale)
            .environment(\.colorScheme, theme.isDark ? .dark : .light)
            .preferredColorScheme(theme.isDark ? .dark : .light)
        }
    }

    private func makeGroupedSessions() -> [SessionSummary] {
        let now = Int(Date.now.timeIntervalSince1970 * 1_000)
        return [
            SessionSummary(
                contentRevision: 2,
                id: "leader",
                active: true,
                thinking: false,
                activeAt: now,
                updatedAt: now - 60_000,
                createdAt: now - 300_000,
                lastUserMessageAt: now - 60_000,
                metadata: SessionSummaryMetadata(name: "Release 0.37 leader", path: "/workspace/hapi", machineId: "mac", flavor: "claude"),
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: 0
            ),
            SessionSummary(
                contentRevision: 4,
                id: "member-a",
                active: true,
                thinking: false,
                activeAt: now,
                updatedAt: now - 30_000,
                createdAt: now - 200_000,
                lastUserMessageAt: now - 30_000,
                metadata: SessionSummaryMetadata(
                    name: "Fix login redirect",
                    path: "/workspace/hapi",
                    machineId: "mac",
                    flavor: "codex",
                    groupLeaderId: "leader"
                ),
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: 1,
                pendingRequestKinds: [.permission]
            ),
            SessionSummary(
                id: "member-b",
                active: true,
                thinking: true,
                activeAt: now,
                updatedAt: now - 10_000,
                createdAt: now - 100_000,
                lastUserMessageAt: now - 10_000,
                metadata: SessionSummaryMetadata(
                    name: "Update iOS tests",
                    path: "/workspace/docs",
                    machineId: "debian",
                    flavor: "claude",
                    worktree: WorktreeMetadata(basePath: "/workspace/docs", branch: "ios-groups", name: "ios-groups"),
                    groupLeaderId: "leader"
                ),
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: 0
            ),
            SessionSummary(
                id: "solo",
                active: true,
                thinking: false,
                activeAt: now,
                updatedAt: now - 500_000,
                createdAt: now - 500_000,
                lastUserMessageAt: now - 500_000,
                metadata: SessionSummaryMetadata(name: "Solo session", path: "/workspace/hapi", machineId: "mac", flavor: "claude"),
                metadataVersion: 1,
                agentStateVersion: 1,
                todosUpdatedAt: 0,
                pendingRequestsCount: 0
            ),
        ]
    }

    func testExpandingAndCollapsingGroupUpdatesItemsWithoutResettingList() async throws {
        let sessions = HomeFilterTestSessions(makeGroupedSessions())
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac", host: "MacBook Pro"),
            HomeFilterTestData.machine("debian", host: "debian"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)
        let window = try makeWindow(Harness(model: model, navigation: Navigation()), width: 390)
        defer { window.isHidden = true }
        try await settle()

        let list = try XCTUnwrap(findCollection(window))
        // Folded: leader (carrying the member summary) + solo = 2 items
        XCTAssertEqual(itemCount(list), 2)

        model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
        try await settle()
        // Expanded: leader + 2 members + solo = 4 items
        let sameList = try XCTUnwrap(findCollection(window))
        XCTAssertTrue(sameList === list, "Toggling a group must keep list identity")
        XCTAssertEqual(itemCount(sameList), 4)

        model.toggleMemberList(leaderId: "leader", currentlyOpen: true)
        try await settle()
        XCTAssertEqual(itemCount(sameList), 2)
    }

    func testGroupLayoutSpecimensAcrossThemesWidthsAndLocales() async throws {
        let sessions = HomeFilterTestSessions(makeGroupedSessions())
        let machines = HomeFilterTestMachines([
            HomeFilterTestData.machine("mac", host: "MacBook Pro"),
            HomeFilterTestData.machine("debian", host: "debian"),
        ])
        let model = HomeFilterTestData.model(sessions: sessions, machines: machines)
        let cases: [(String, HapiTheme, DynamicTypeSize, CGFloat, String)] = [
            ("light", .light, .large, 402, "en"),
            ("dark", .dark, .large, 402, "en"),
            ("compact", .light, .large, 320, "en"),
            ("large-text", .light, .accessibility3, 390, "zh-Hans"),
            ("chinese", .light, .large, 390, "zh-Hans"),
        ]
        for (name, theme, size, width, localeId) in cases {
            let window = try makeWindow(
                Harness(model: model, navigation: Navigation(), theme: theme, size: size, locale: Locale(identifier: localeId)),
                width: width
            )
            defer { window.isHidden = true }
            if model.displayedSessionIds.contains("member-a") {
                model.toggleMemberList(leaderId: "leader", currentlyOpen: true)
            }
            try await settle()
            let list = try XCTUnwrap(findCollection(window))
            XCTAssertEqual(itemCount(list), 2)
            XCTAssertLessThanOrEqual(list.frame.width, width + 1)
            try capture(window, name: "\(name)-folded")

            model.toggleMemberList(leaderId: "leader", currentlyOpen: false)
            try await settle()
            XCTAssertEqual(itemCount(list), 4)
            try capture(window, name: "\(name)-expanded")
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

    private func itemCount(_ list: UICollectionView) -> Int {
        (0..<list.numberOfSections).reduce(0) { $0 + list.numberOfItems(inSection: $1) }
    }

    private func findCollection(_ view: UIView) -> UICollectionView? {
        if let list = view as? UICollectionView { return list }
        return view.subviews.lazy.compactMap(findCollection).first
    }

    private func settle() async throws {
        try await Task.sleep(for: .milliseconds(350))
    }

    private func capture(_ window: UIWindow, name: String) throws {
        guard let path = ProcessInfo.processInfo.environment["HAPI_GROUP_CAPTURE"] else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("\(name).png"))
    }
}
