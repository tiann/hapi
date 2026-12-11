import HapiProtocol
import HapiUI
import SwiftUI
import UIKit

/// Open path shared by the card Button and unit tests (avoids UIControl hunting).
func openDisplayLinksHref(_ href: String, using open: (URL) -> Void) {
    guard let link = displayableHttpURL(from: href) else { return }
    open(link)
}

/// Shared validator first; then Foundation URL for open (escape spaces for URL(string:)).
func displayableHttpURL(from href: String) -> URL? {
    guard isDisplayableHttpHref(href) else { return nil }
    let trimmed = href.displayLinkHrefPaddingStripped
    let openHref = trimmed
        .replacingOccurrences(of: " ", with: "%20")
        .replacingOccurrences(of: "\u{00A0}", with: "%C2%A0")
    if let url = URL(string: openHref) {
        return url
    }
    return URL(string: trimmed.replacingOccurrences(of: " ", with: "%20"))
}

/// UIKit-backed stamp so unit-level presentation tests can find the id via a
/// `UIView` walk. `DisplayLinksOpenPresentationTests` is a plain `XCTestCase`
/// (no `XCUIApplication` / `XCUIElement`) hosting a `UIHostingController` — the
/// only available locator is UIView.accessibilityIdentifier. A SwiftUI Button
/// `.accessibilityIdentifier` often never materialises there; the alternative
/// would be promoting the assertion to an XCUITest app host, which is
/// disproportionate to "open affordance mounted". Same pattern as
/// ScratchlistAccessibilityProbe. Probe only ids that a test asserts.
private struct DisplayLinksAccessibilityProbe: UIViewRepresentable {
    let identifier: String

    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.accessibilityIdentifier = identifier
        view.isAccessibilityElement = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        view.accessibilityIdentifier = identifier
    }
}

/// Port of web `DisplayLinksCard`: tappable http(s) URL rows with Copy.
struct DisplayLinksBlockView: View {
    let block: DisplayLinksBlock

    @Environment(\.hapiPasteboard) private var pasteboard
    /// Same path as markdown links — HTTP confirmation + in-app HTTPS on iOS.
    @Environment(\.hapiOpenURL) private var hapiOpenURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(String(localized: "Links"))
                .font(.caption)
                .foregroundStyle(.secondary)
            ForEach(Array(block.urls.enumerated()), id: \.offset) { index, url in
                if displayableHttpURL(from: url.href) != nil {
                    HStack(alignment: .center, spacing: 8) {
                        Button {
                            openDisplayLinksHref(url.href) { link in
                                hapiOpenURL(link)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(url.title?.isEmpty == false ? url.title! : url.href)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(.link)
                                if let title = url.title, !title.isEmpty {
                                    Text(url.href)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                            .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(url.title?.isEmpty == false ? url.title! : url.href)
                        .accessibilityIdentifier("display-links-open-\(index)")
                        .background {
                            DisplayLinksAccessibilityProbe(identifier: "display-links-open-\(index)")
                                .frame(width: 1, height: 1)
                                .allowsHitTesting(false)
                        }
                        Button {
                            let href = url.href
                            let pasteboard = pasteboard
                            Task { @MainActor in
                                pasteboard.copy(href)
                            }
                        } label: {
                            Text(String(localized: "Copy Link"))
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(String(localized: "Copy Link"))
                        .accessibilityIdentifier("display-links-copy-\(index)")
                    }
                } else {
                    Text(url.title?.isEmpty == false ? url.title! : url.href)
                        .font(.body)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(Color.secondary.opacity(0.25))
        )
    }
}
