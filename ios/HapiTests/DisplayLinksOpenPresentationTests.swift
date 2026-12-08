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
    func testHttpCardOpenPathRoutesThroughInjectedHandler() throws {
        let recorder = OpenedURLRecorder()
        let href = "http://example.com/report"

        // Exercise the same open helper the Button calls — SwiftUI Buttons do not
        // surface as UIControl under UIHostingController, so UIKit touchUpInside
        // cannot drive them reliably in this harness.
        openDisplayLinksHref(href) { url in
            recorder.record(url)
        }
        XCTAssertEqual(recorder.urls.map(\.absoluteString), [href])
        // Policy path used by LinkOpenHandling for the same URL.
        XCTAssertEqual(HrefPolicy.classify(href), .confirmFirst)

        // Card still mounts the open affordance with the expected identifier.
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
        XCTAssertTrue(
            hasAccessibilityIdentifier(in: host.view, identifier: "display-links-open-0"),
            "expected display-links open affordance to mount with accessibility id"
        )
    }

    private func hasAccessibilityIdentifier(in root: UIView, identifier: String) -> Bool {
        if root.accessibilityIdentifier == identifier { return true }
        if let elements = root.accessibilityElements {
            for element in elements {
                if let view = element as? UIView, hasAccessibilityIdentifier(in: view, identifier: identifier) {
                    return true
                }
                if let identifiable = element as? UIAccessibilityIdentification,
                   identifiable.accessibilityIdentifier == identifier {
                    return true
                }
            }
        }
        for child in root.subviews {
            if hasAccessibilityIdentifier(in: child, identifier: identifier) { return true }
        }
        return false
    }
}
