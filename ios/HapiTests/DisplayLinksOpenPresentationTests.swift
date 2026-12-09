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
        // Host in a real UIWindow — SwiftUI accessibility ids do not surface on a
        // detached UIHostingController view (same harness as Scratchlist / Permission).
        let block = DisplayLinksBlock(
            id: "links-1",
            localId: nil,
            createdAt: 0,
            invokedAt: nil,
            urls: [DisplayLinkItem(href: href, title: "Report")],
            meta: nil
        )
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(
            rootView: DisplayLinksBlockView(block: block)
                .environment(\.hapiOpenURL, HapiOpenURLAction { url in
                    recorder.record(url)
                })
        )
        window.rootViewController = host
        window.bounds = CGRect(x: 0, y: 0, width: 320, height: 200)
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        XCTAssertTrue(
            hasAccessibilityIdentifier("display-links-open-0", in: window),
            "expected display-links open affordance to mount with accessibility id"
        )
    }

    private func hasAccessibilityIdentifier(_ identifier: String, in view: UIView) -> Bool {
        if view.accessibilityIdentifier == identifier { return true }
        if let elements = view.accessibilityElements {
            for element in elements {
                if let identifiable = element as? UIAccessibilityIdentification,
                   identifiable.accessibilityIdentifier == identifier {
                    return true
                }
            }
        }
        let elementCount = view.accessibilityElementCount()
        if elementCount != NSNotFound {
            for index in 0..<elementCount {
                guard let element = view.accessibilityElement(at: index) else { continue }
                if let identifiable = element as? UIAccessibilityIdentification,
                   identifiable.accessibilityIdentifier == identifier {
                    return true
                }
                if let child = element as? UIView,
                   hasAccessibilityIdentifier(identifier, in: child) {
                    return true
                }
            }
        }
        for child in view.subviews {
            if hasAccessibilityIdentifier(identifier, in: child) { return true }
        }
        return false
    }
}
