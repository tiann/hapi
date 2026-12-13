import Observation
import SwiftUI
import UIKit
import XCTest
@testable import HapiUI

@MainActor
final class TranscriptRefreshTests: XCTestCase {
    struct Row: Identifiable, Equatable {
        let id: String
        var height: CGFloat = 120
        var pool: String? = nil
    }

    struct Sample: Equatable {
        let basePath: String
        let dark: Bool
        let size: DynamicTypeSize
        let locale: String
        let direction: LayoutDirection
    }

    @Observable @MainActor
    final class Driver {
        var rows = (0..<80).map { Row(id: String($0)) }
        var version = 0
        var basePath = "/before"
        var dark = false
        var locale = Locale(identifier: "en")
        var direction = LayoutDirection.leftToRight
        var actionToken = 0
        var useReusePools = false
        @ObservationIgnored var lastAction = -1
        @ObservationIgnored var layouts: [Int] = []
        @ObservationIgnored var samples: [String: Sample] = [:]
        @ObservationIgnored var actions: [String: HapiOpenURLAction] = [:]
    }

    private struct Harness: View {
        let driver: Driver
        var body: some View {
            let token = driver.actionToken
            ListView(driver: driver)
                .hapiTheme(driver.dark ? .dark : .light)
                .environment(\.locale, driver.locale)
                .environment(\.layoutDirection, driver.direction)
                .environment(\.hapiOpenURL, HapiOpenURLAction { _ in
                    Task { @MainActor in driver.lastAction = token }
                })
        }
    }

    private struct ListView: View {
        let driver: Driver
        var body: some View {
            // An ordinary value capture, not a live observable read in a row.
            let basePath = driver.basePath
            AnchoredTranscriptList(
                items: driver.rows, historyVersion: driver.version, jumpToken: 0,
                historyControlID: "history", onViewport: { _ in },
                onLayout: { version, _ in driver.layouts.append(version) },
                reuseIdentifier: driver.useReusePools ? { row in
                    row.pool ?? "pool-\((Int(row.id) ?? 0) % 3)"
                } : { _ in "message" }
            ) { row in
                AnyView(ProbeRow(row: row, basePath: basePath, driver: driver))
            }
        }
    }

    private struct ProbeRow: View {
        let row: Row
        let basePath: String
        let driver: Driver
        @Environment(\.dynamicTypeSize) private var size
        var body: some View {
            Text(row.id)
                .frame(maxWidth: .infinity)
                .frame(height: row.height + (size.isAccessibilitySize ? 60 : 0))
                .background(Probe(id: row.id, basePath: basePath, driver: driver))
        }
    }

    private struct Probe: UIViewRepresentable {
        let id: String
        let basePath: String
        let driver: Driver
        func makeUIView(context: Context) -> UIView { UIView() }
        func updateUIView(_ view: UIView, context: Context) {
            let environment = context.environment
            driver.samples[id] = Sample(basePath: basePath, dark: environment.hapiTheme.isDark,
                                        size: environment.dynamicTypeSize, locale: environment.locale.identifier,
                                        direction: environment.layoutDirection)
            driver.actions[id] = environment.hapiOpenURL
        }
    }

    private func host(_ driver: Driver) throws -> (UIWindow, TranscriptCollectionController<Row>, UICollectionView) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.setDynamicTypeSize(.large)
        let host = UIHostingController(rootView: Harness(driver: driver))
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        func find(_ controller: UIViewController) -> TranscriptCollectionController<Row>? {
            if let result = controller as? TranscriptCollectionController<Row> { return result }
            return controller.children.lazy.compactMap(find).first
        }
        let controller = try XCTUnwrap(find(host))
        return (window, controller, try XCTUnwrap(controller.view as? UICollectionView))
    }

    private func settle(_ condition: () -> Bool = { true }, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            if condition() {
                try? await Task.sleep(for: .milliseconds(100))
                return
            }
        }
        XCTFail("Transcript did not settle", file: file, line: line)
    }

    private func browse(_ view: UICollectionView, index: Int) async {
        view.delegate?.scrollViewWillBeginDragging?(view)
        view.scrollToItem(at: IndexPath(item: index, section: 0), at: .top, animated: false)
        await settle()
    }

    func testOffscreenUpdatesKeepVisibleHostingConfigurationsAndStillResizeChangedRows() async throws {
        let driver = Driver()
        let (window, controller, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        await browse(view, index: 25)
        let cell = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0)))
        let offset = cell.frame.minY - view.contentOffset.y
        #if DEBUG
        let configurations = controller.cellConfigurationCount
        #endif
        for version in 1...3 {
            driver.rows[79].height += 20
            driver.version = version
            await settle { driver.layouts.contains(version) }
        }
        #if DEBUG
        XCTAssertEqual(controller.cellConfigurationCount, configurations,
                       "Offscreen streaming must not reinstall unchanged visible hosting roots")
        #endif
        XCTAssertEqual(cell.frame.minY - view.contentOffset.y, offset, accuracy: 1)
        driver.rows[25].height += 70
        await settle { abs(cell.frame.height - 190) < 1 }
        XCTAssertEqual(cell.frame.minY - view.contentOffset.y, offset, accuracy: 1)
        await browse(view, index: 79)
        let tail = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 79, section: 0)))
        XCTAssertEqual(tail.frame.height, 180, accuracy: 1, "Recycled cells must use the latest offscreen value")
    }

    func testEnvironmentOnlyChangesReachVisibleRows() async throws {
        let driver = Driver()
        let (window, controller, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        await browse(view, index: 25)
        #if DEBUG
        let configurations = controller.cellConfigurationCount
        #endif
        // No item or closure capture changes: only the environment does.
        driver.dark = true
        await settle { driver.samples["25"]?.dark == true }
        XCTAssertEqual(driver.samples["25"]?.dark, true, "A theme change must reach hosted rows")
        #if DEBUG
        XCTAssertEqual(controller.cellConfigurationCount, configurations)
        #endif
        window.setDynamicTypeSize(.accessibility2)
        await settle { driver.samples["25"]?.size == .accessibility2 }
        let cell = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0)))
        XCTAssertEqual(cell.frame.height, 180, accuracy: 1, "A system text size change must re-measure rows")
    }

    func testEqualItemsReceiveLatestEnvironmentValueCapturesAndActions() async throws {
        let driver = Driver()
        let (window, controller, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        await browse(view, index: 25)
        #if DEBUG
        let configurations = controller.cellConfigurationCount
        #endif
        driver.basePath = "/after"
        driver.dark = true
        driver.actionToken = 1
        let expected = Sample(basePath: "/after", dark: true, size: .large, locale: "en", direction: .leftToRight)
        await settle { driver.samples["25"] == expected }
        XCTAssertEqual(driver.samples["25"], expected)
        #if DEBUG
        XCTAssertEqual(controller.cellConfigurationCount, configurations)
        #endif
        try XCTUnwrap(driver.actions["25"])(URL(string: "hapi-file://?path=test")!)
        await settle { driver.lastAction == 1 }
        // UIKit may itself request cells again when layout-direction traits
        // change; only ordinary data/context updates have a zero-config budget.
        driver.locale = Locale(identifier: "ar")
        driver.direction = .rightToLeft
        window.setDynamicTypeSize(.accessibility2)
        let recycled = Sample(basePath: "/after", dark: true, size: .accessibility2, locale: "ar", direction: .rightToLeft)
        await settle { driver.samples["25"] == recycled }
        let cell = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0)))
        XCTAssertEqual(cell.frame.height, 180, accuracy: 1, "Environment-only changes must still self-size")
        await browse(view, index: 60)
        XCTAssertEqual(driver.samples["60"], recycled)
    }

    func testReusePoolsAndTailAppendKeepOffscreenEditsAndPrefixStable() async throws {
        let driver = Driver()
        driver.useReusePools = true
        let (window, controller, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        await browse(view, index: 20)
        let anchorCell = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 20, section: 0)))
        let anchorOffset = anchorCell.frame.minY - view.contentOffset.y
        #if DEBUG
        let configsBefore = controller.cellConfigurationCount
        #endif

        // Mutate a far-offscreen row (hits the offscreen skip path) without touching visible rows.
        driver.rows[79].height = 240
        driver.version = 1
        await settle { driver.layouts.contains(1) }
        #if DEBUG
        XCTAssertEqual(controller.cellConfigurationCount, configsBefore,
                       "Far-offscreen edits must not reconfigure visible cells across reuse pools")
        #endif
        XCTAssertEqual(anchorCell.frame.minY - view.contentOffset.y, anchorOffset, accuracy: 1)

        // Append two new rows at the tail (preserves leading prefix frames while reading mid-list).
        driver.rows.append(Row(id: "80", height: 150))
        driver.rows.append(Row(id: "81", height: 210))
        driver.version = 2
        await settle { driver.layouts.contains(2) }
        XCTAssertEqual(anchorCell.frame.minY - view.contentOffset.y, anchorOffset, accuracy: 1)

        // Scroll to the tail: both the offscreen-edited row and newly appended rows must size accurately.
        await browse(view, index: 79)
        let editedTail = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 79, section: 0)))
        XCTAssertEqual(editedTail.frame.height, 240, accuracy: 1)
        XCTAssertEqual(editedTail.reuseIdentifier, "pool-\(79 % 3)")

        await browse(view, index: 81)
        let appendedTail = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 81, section: 0)))
        XCTAssertEqual(appendedTail.frame.height, 210, accuracy: 1)
        XCTAssertEqual(appendedTail.reuseIdentifier, "pool-\(81 % 3)")

        // Changing a visible item's reuse identifier (e.g. prose -> code during
        // streaming) must reload cleanly instead of crashing UIKit reconfigureItems.
        driver.rows[81].pool = "pool-dynamic"
        driver.rows[81].height = 260
        driver.version = 3
        await settle { driver.layouts.contains(3) }
        let reloadedTail = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 81, section: 0)))
        XCTAssertEqual(reloadedTail.reuseIdentifier, "pool-dynamic")
        XCTAssertEqual(reloadedTail.frame.height, 260, accuracy: 1)
    }
}

private extension UIWindow {
    /// Change text size as the system does. On iOS 27 a SwiftUI
    /// `dynamicTypeSize` override does not reach a UIKit representable's
    /// `context.environment`, and the app never overrides it above the list.
    func setDynamicTypeSize(_ size: DynamicTypeSize) {
        traitOverrides.preferredContentSizeCategory = UIContentSizeCategory(size)
    }
}
