import Foundation
import HapiProtocol
import HapiUI
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

/// Thread-safe capture for `@Sendable` `HapiOpenURLAction` handlers (Swift 6).
private final class OpenedURLRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var _urls: [URL] = []

    func record(_ url: URL) {
        lock.lock()
        _urls.append(url)
        lock.unlock()
    }

    var urls: [URL] {
        lock.lock()
        defer { lock.unlock() }
        return _urls
    }
}

/// Card taps must use `\.hapiOpenURL` (HTTP confirmation + in-app HTTPS),
/// not SwiftUI `Link` / system openURL.
@MainActor
final class DisplayLinksOpenPresentationTests: XCTestCase {
    func testHttpCardTapRoutesThroughHapiOpenURL() throws {
        let recorder = OpenedURLRecorder()
        let href = "http://example.com/report"
        let block = DisplayLinksBlock(
            id: "links-1",
            localId: nil,
            createdAt: 0,
            invokedAt: nil,
            urls: [DisplayLinkItem(href: href, title: "Report")],
            meta: nil
        )
        let host = UIHostingController(
            rootView: DisplayLinksBlockView(block: block)
                .environment(\.hapiOpenURL, HapiOpenURLAction { url in
                    recorder.record(url)
                })
                .frame(width: 320, height: 200)
        )
        host.view.bounds = CGRect(x: 0, y: 0, width: 320, height: 200)
        host.view.layoutIfNeeded()

        let button = try XCTUnwrap(
            findControl(in: host.view, identifier: "display-links-open-0") as? UIControl
        )
        button.sendActions(for: .touchUpInside)

        XCTAssertEqual(recorder.urls.map(\.absoluteString), [href])
        // Policy path used by LinkOpenHandling for the same URL.
        XCTAssertEqual(HrefPolicy.classify(href), .confirmFirst)
    }

    private func findControl(in root: UIView, identifier: String) -> UIView? {
        if root.accessibilityIdentifier == identifier { return root }
        for child in root.subviews {
            if let found = findControl(in: child, identifier: identifier) { return found }
        }
        return nil
    }
}
