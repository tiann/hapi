import HapiProtocol
import HapiUI
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

/// Card taps must use `\.hapiOpenURL` (HTTP confirmation + in-app HTTPS),
/// not SwiftUI `Link` / system openURL.
@MainActor
final class DisplayLinksOpenPresentationTests: XCTestCase {
    func testHttpCardTapRoutesThroughHapiOpenURL() throws {
        var opened: [URL] = []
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
                    opened.append(url)
                })
                .frame(width: 320, height: 200)
        )
        host.view.bounds = CGRect(x: 0, y: 0, width: 320, height: 200)
        host.view.layoutIfNeeded()

        let button = try XCTUnwrap(
            findControl(in: host.view, identifier: "display-links-open-0") as? UIControl
        )
        button.sendActions(for: .touchUpInside)

        XCTAssertEqual(opened.map(\.absoluteString), [href])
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
