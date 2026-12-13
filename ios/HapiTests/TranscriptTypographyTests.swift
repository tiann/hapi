import Observation
import SwiftUI
import UIKit
import XCTest
@testable import HapiUI

@MainActor
final class TranscriptTypographyTests: XCTestCase {
    struct Row: Identifiable, Equatable {
        let id: String
        let text: String
    }

    @Observable @MainActor
    final class Driver {
        let rows = (0..<80).map {
            Row(id: String($0), text: "Message \($0) · 中英文阅读。" + String(repeating: "Dynamic Type keeps long answers readable. ", count: 3))
        }
        var size = DynamicTypeSize.large
        var weight: LegibilityWeight? = .regular
        var width: CGFloat = 390
        var version = 0
        @ObservationIgnored var layouts: [Int] = []
        @ObservationIgnored var typography: HapiTypography?
    }

    private struct Probe: UIViewRepresentable {
        let driver: Driver
        func makeUIView(context: Context) -> UIView { UIView() }
        func updateUIView(_ view: UIView, context: Context) {
            driver.typography = context.environment.hapiTypography
        }
    }

    private struct TextRow: View {
        let row: Row
        @Environment(\.hapiTypography) private var typography
        var body: some View {
            Text(row.text)
                .font(typography.bodyFont)
                .lineSpacing(typography.bodyLineSpacing)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private struct Harness: View {
        let driver: Driver
        var body: some View {
            AnchoredTranscriptList(items: driver.rows, historyVersion: driver.version, jumpToken: 0,
                                   historyControlID: "history", onViewport: { _ in },
                                   onLayout: { version, _ in driver.layouts.append(version) }) { row in
                AnyView(TextRow(row: row))
            }
            .overlay { Probe(driver: driver).frame(width: 0, height: 0) }
            .frame(width: driver.width, height: 700)
            .hapiTypography()
            .environment(\.dynamicTypeSize, driver.size)
            .environment(\.legibilityWeight, driver.weight)
        }
    }

    private func host(_ driver: Driver) throws -> (UIWindow, UICollectionView) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: Harness(driver: driver))
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        func find(_ view: UIView) -> UICollectionView? {
            if let collection = view as? UICollectionView { return collection }
            return view.subviews.firstMatchResult(find)
        }
        return (window, try XCTUnwrap(find(host.view)))
    }

    private func settle(_ condition: () -> Bool = { true }, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            if condition() {
                try? await Task.sleep(for: .milliseconds(160))
                return
            }
        }
        XCTFail("Typography layout did not settle", file: file, line: line)
    }

    private func browse(_ view: UICollectionView, index: Int) async throws -> UICollectionViewCell {
        view.delegate?.scrollViewWillBeginDragging?(view)
        view.scrollToItem(at: IndexPath(item: index, section: 0), at: .top, animated: false)
        await settle()
        view.contentOffset.y += 31
        view.layoutIfNeeded()
        await settle()
        return try XCTUnwrap(view.cellForItem(at: IndexPath(item: index, section: 0)))
    }

    private func diagnosticSample(anchorID: String, driver: Driver, view: UICollectionView,
                                  phase: String, elapsedMilliseconds: Int) -> [String: Any] {
        #if DEBUG
        let layoutSnapshot = (view.collectionViewLayout as? TranscriptLayout)?
            .diagnosticSnapshot(anchorID: anchorID, in: view) ?? ["layout": "not TranscriptLayout"]
        #else
        let layoutSnapshot: [String: Any] = ["layout": "release"]
        #endif
        let visibleRows = view.indexPathsForVisibleItems.sorted().map { indexPath -> [String: Any] in
            let frame = view.cellForItem(at: indexPath)?.frame ?? .zero
            return [
                "id": String(indexPath.item),
                "item": indexPath.item,
                "frame": [Double(frame.minX), Double(frame.minY), Double(frame.width), Double(frame.height)],
            ]
        }
        return [
            "phase": phase,
            "elapsedMilliseconds": elapsedMilliseconds,
            "dynamicTypeSize": String(describing: driver.size),
            "bodySize": (driver.typography.map { Double($0.bodySize) } as Any?) ?? NSNull(),
            "layoutVersions": Array(driver.layouts.suffix(12)),
            "visibleRows": visibleRows,
            "layout": layoutSnapshot,
        ]
    }

    private func elapsedMilliseconds(since start: TimeInterval) -> Int {
        Int(((ProcessInfo.processInfo.systemUptime - start) * 1_000).rounded())
    }

    private func attachDiagnosticTrace(_ samples: [[String: Any]], anchorID: String,
                                       expectedOffset: CGFloat,
                                       name: String = "growing-text-deep-offset-diagnostics") {
        let record: [String: Any] = [
            "anchorID": anchorID,
            "expectedAnchorOffset": Double(expectedOffset),
            "device": UIDevice.current.name,
            "systemVersion": UIDevice.current.systemVersion,
            "processVersion": ProcessInfo.processInfo.operatingSystemVersionString,
            "samples": samples,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys, .prettyPrinted]) else {
            return
        }
        // Attach the full trace before touching the simulator's console pipe.
        let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)

        let summary: [String: Any] = [
            "attachment": name, "bytes": data.count, "sampleCount": samples.count,
            "anchorID": anchorID, "expectedAnchorOffset": Double(expectedOffset),
        ]
        if let line = try? JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys]) {
            print("HAPI_TRANSCRIPT_DIAGNOSTIC_SUMMARY \(String(decoding: line, as: UTF8.self))")
        }
    }

    func testEqualItemsResizeAtLargeTextAndKeepTheHistoryAnchor() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        XCTAssertEqual(try XCTUnwrap(driver.typography).bodySize, 16, accuracy: 0.01)
        let farHeight = try await browse(view, index: 60).frame.height
        let cell = try await browse(view, index: 25)
        let oldHeight = cell.frame.height
        let offset = cell.frame.minY - view.contentOffset.y
        driver.size = .xxxLarge
        let index = IndexPath(item: 25, section: 0)
        await settle {
            view.layoutIfNeeded()
            return (driver.typography?.bodySize ?? 0) > 16
                && view.indexPathsForVisibleItems.contains(index)
                && (view.cellForItem(at: index)?.frame.height ?? 0) > oldHeight
        }
        // The previous cell reference may have been recycled during invalidation.
        view.layoutIfNeeded()
        let resized = try XCTUnwrap(view.cellForItem(at: index))
        XCTAssertEqual(resized.frame.minY - view.contentOffset.y, offset, accuracy: 1)
        let typography = try XCTUnwrap(driver.typography)
        XCTAssertEqual(typography.inlineCodeSize / typography.bodySize, 15 / 16, accuracy: 0.001)
        let recycled = try await browse(view, index: 60)
        XCTAssertGreaterThan(recycled.frame.height, farHeight)
    }

    func testMaximumAccessibilitySizeAndBoldTextPreserveBottomFollowing() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        driver.size = .accessibility5
        driver.weight = .bold
        await settle { (driver.typography?.bodySize ?? 0) > 40 && driver.typography?.boldText == true }
        try await waitAtLeast("accessibility5-bottom", .zero) {
            abs(view.contentOffset.y - (view.contentSize.height - view.bounds.height)) <= 1
                && (view.cellForItem(at: IndexPath(item: 79, section: 0))?.frame.height ?? 0) > 500
        }
        XCTAssertEqual(view.contentOffset.y, view.contentSize.height - view.bounds.height, accuracy: 1)
        let cell = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 79, section: 0)))
        XCTAssertGreaterThan(cell.frame.height, 500)
        driver.size = .large
        await settle { driver.typography?.bodySize == 16 }
        try await waitAtLeast("large-bottom", .zero) {
            abs(view.contentOffset.y - (view.contentSize.height - view.bounds.height)) <= 1
        }
        XCTAssertEqual(view.contentOffset.y, view.contentSize.height - view.bounds.height, accuracy: 1)
    }

    func testShrinkingTextClampsAnOffsetBeyondTheNewRowHeight() async throws {
        let driver = Driver()
        driver.size = .accessibility5
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let cell = try await browse(view, index: 25)
        let oldHeight = cell.frame.height
        let index = IndexPath(item: 25, section: 0)
        view.contentOffset.y = cell.frame.minY + 400
        view.layoutIfNeeded()
        await settle()
        let anchorID = "25"
        var diagnostics: [[String: Any]] = []
        diagnostics.append(diagnosticSample(anchorID: anchorID, driver: driver, view: view,
                                            phase: "before-typography-change", elapsedMilliseconds: 0))
        defer {
            attachDiagnosticTrace(diagnostics, anchorID: anchorID, expectedOffset: 1,
                                  name: "shrinking-text-clamp-diagnostics")
        }
        let elapsedStart = ProcessInfo.processInfo.systemUptime
        var clampMilliseconds: Int?
        driver.size = .large
        // A first, intermediate self-sizing pass can already be shorter than the old
        // row before the final measurement applies the clamp. Wait (same 2-second
        // bound) for the measured row to end at the viewport top; the assertion below
        // is unchanged and still fails if the clamp never happens.
        await settle {
            view.layoutIfNeeded()
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "wait-for-clamp",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
            guard let updated = view.cellForItem(at: index) else { return false }
            let clamped = driver.typography?.bodySize == 16 && updated.frame.height < oldHeight
                && abs(updated.frame.maxY - view.contentOffset.y - 1) <= 1
            if clamped { clampMilliseconds = elapsedMilliseconds(since: elapsedStart) }
            return clamped
        }
        // How long the product took to clamp after the type size changed (CI collects it).
        print("CLAMP_WAIT ms=\(clampMilliseconds.map { String($0) } ?? "timeout")")
        view.layoutIfNeeded()
        let resized = try XCTUnwrap(view.cellForItem(at: index))
        diagnostics.append(diagnosticSample(
            anchorID: anchorID, driver: driver, view: view, phase: "assertion",
            elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
        ))
        XCTAssertEqual(resized.frame.maxY - view.contentOffset.y, 1, accuracy: 1)
    }

    func testGrowingTextDoesNotClampADeepOffsetToAnUnmeasuredEstimate() async throws {
        let driver = Driver()
        driver.size = .accessibility3
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let cell = try await browse(view, index: 25)
        // Keep the anchor inside this measured row on iPad as well as iPhone.
        // A fixed 350pt can already be in the next row with tablet metrics.
        let deepOffset = min(350, cell.frame.height / 2)
        XCTAssertGreaterThan(deepOffset, 100, "Exercise an offset beyond the unmeasured height estimate")
        view.contentOffset.y = cell.frame.minY + deepOffset
        view.layoutIfNeeded()
        await settle()

        let anchorID = "25"
        var diagnostics: [[String: Any]] = []
        diagnostics.append(diagnosticSample(anchorID: anchorID, driver: driver, view: view,
                                            phase: "before-typography-change", elapsedMilliseconds: 0))
        defer {
            attachDiagnosticTrace(diagnostics, anchorID: anchorID, expectedOffset: deepOffset)
        }

        let previousSize = try XCTUnwrap(driver.typography).bodySize
        let elapsedStart = ProcessInfo.processInfo.systemUptime
        driver.size = .accessibility5
        var observedTypographyChange = false
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "wait-for-typography",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
            if (driver.typography?.bodySize ?? 0) > previousSize {
                observedTypographyChange = true
                break
            }
        }
        XCTAssertTrue(observedTypographyChange, "Typography did not update within the existing 2-second bound")

        // Preserve the original assertion timing while sampling the 160 ms settle window.
        for _ in 0..<8 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "settle-before-assertion",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
        }
        let grown = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0)))
        let assertionOffset = view.contentOffset.y - grown.frame.minY
        diagnostics.append(diagnosticSample(
            anchorID: anchorID, driver: driver, view: view, phase: "assertion",
            elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
        ))

        // This is diagnostic observation only. It does not delay or repair layout.
        for _ in 0..<100 {
            try? await Task.sleep(for: .milliseconds(20))
            diagnostics.append(diagnosticSample(
                anchorID: anchorID, driver: driver, view: view, phase: "post-assertion",
                elapsedMilliseconds: elapsedMilliseconds(since: elapsedStart)
            ))
        }

        XCTAssertEqual(assertionOffset, deepOffset, accuracy: 1)
    }

    func testReadingWidthAndBoldTextChangesKeepHistoryInPlace() async throws {
        let driver = Driver()
        let (window, view) = try host(driver)
        defer { window.isHidden = true }
        await settle { driver.layouts.contains(0) }
        let cell = try await browse(view, index: 25)
        let offset = cell.frame.minY - view.contentOffset.y
        for width: CGFloat in [1024, 768, 507, 320] {
            driver.width = width
            await settle {
                view.layoutIfNeeded()
                guard let frame = view.cellForItem(at: IndexPath(item: 25, section: 0))?.frame else { return false }
                return abs(view.bounds.width - width) < 1
                    && abs(frame.width - HapiReadingLayout.contentWidth(in: width)) < 1
                    && abs(frame.midX - width / 2) < 1
                    && abs(frame.minY - view.contentOffset.y - offset) < 1
            }
            view.layoutIfNeeded()
            let frame = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0))).frame
            XCTAssertEqual(frame.width, HapiReadingLayout.contentWidth(in: width), accuracy: 1)
            XCTAssertEqual(frame.midX, width / 2, accuracy: 1)
            XCTAssertEqual(frame.minY - view.contentOffset.y, offset, accuracy: 1)
        }
        driver.weight = .bold
        await settle { driver.typography?.boldText == true }
        view.layoutIfNeeded()
        let frame = try XCTUnwrap(view.cellForItem(at: IndexPath(item: 25, section: 0))).frame
        XCTAssertEqual(frame.minY - view.contentOffset.y, offset, accuracy: 1)
    }
}
