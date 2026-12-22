import HapiProtocol
import HapiUI
import SwiftUI
import UIKit

// MARK: - Screen-owned presenters

/// What a transcript action row asks its screen to present. A screen owns
/// the sheet and the alert, never a recycled row.
struct MessageActionHandlers {
    /// Shows the pre-formatted usage lines of one response.
    var showDetails: ([String]) -> Void
    /// Shares the turn containing the block with this id.
    var shareTurn: (String) -> Void
}

private struct MessageActionHandlersKey: EnvironmentKey {
    static let defaultValue: MessageActionHandlers? = nil
}

extension EnvironmentValues {
    /// Nil (previews, nested transcripts) hides the share and details glyphs.
    var chatMessageActions: MessageActionHandlers? {
        get { self[MessageActionHandlersKey.self] }
        set { self[MessageActionHandlersKey.self] = newValue }
    }
}

private struct SharedTurn: Identifiable {
    let id = UUID()
    let text: String
}

private struct MessageDetails: Identifiable {
    let id = UUID()
    let labels: [String]
}

struct MessageActionsHost: ViewModifier {
    let model: ChatModel
    let owner: String
    @State private var shared: SharedTurn?
    @State private var details: MessageDetails?

    /// The `message:` prefix marks the transcript as being inspected while
    /// the share sheet is up (`ChatModel.isInspectingContent`).
    private var surface: String { "message:share:\(owner)" }

    func body(content: Content) -> some View {
        content
            .environment(\.chatMessageActions, MessageActionHandlers(
                showDetails: { labels in details = MessageDetails(labels: labels) },
                shareTurn: { anchorID in
                    // Resolved on tap: the turn may still be streaming.
                    guard let text = turnShareText(model.blocks, anchorID: anchorID) else { return }
                    model.beginContentInspection()
                    model.retainSurface(surface)
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    shared = SharedTurn(text: text)
                }
            ))
            .sheet(item: $shared, onDismiss: {
                model.releaseSurface(surface)
            }) { turn in
                TextShareSheet(text: turn.text)
                    .presentationDetents([.medium, .large])
            }
            .alert(
                "Message details",
                isPresented: Binding(get: { details != nil }, set: { if !$0 { details = nil } }),
                presenting: details
            ) { _ in
                Button("Close", role: .cancel) {}
            } message: { details in
                Text(verbatim: details.labels.joined(separator: "\n"))
            }
            .onChange(of: model.toolInspection.invalidation) {
                shared = nil
                details = nil
            }
    }
}

private struct TextShareSheet: UIViewControllerRepresentable {
    let text: String

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        // Supply an anchor when UIKit presents the activity UI as an iPad popover.
        controller.popoverPresentationController?.sourceView = controller.view
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

// MARK: - Action row

/// The action row closing an agent response (web `MessageActions`): copy,
/// share, details and time. Glyph artwork lines up with the prose's edge.
struct MessageActionsView: View {
    /// Id of the block the row sits under; identifies the turn to share.
    let anchorID: String
    let footer: MessageFooter

    @Environment(\.chatMessageActions) private var handlers
    @Environment(\.hapiPasteboard) private var pasteboard
    @Environment(\.hapiTheme) private var theme
    @State private var copiedAnchorID: String?

    private var showCopied: Bool { copiedAnchorID == anchorID }

    private static let glyphSize: CGFloat = 32
    /// Half the gap between a 32pt hit area and its ~14pt artwork.
    private static let edgeInset: CGFloat = 9

    private var canShare: Bool { footer.copyText != nil && handlers != nil }
    private var canShowDetails: Bool { !footer.detailLabels.isEmpty && handlers != nil }
    private var hasGlyph: Bool { footer.copyText != nil || canShowDetails }

    var body: some View {
        HStack(spacing: 0) {
            copyButton
            shareButton
            detailsButton
            time.padding(.leading, hasGlyph ? 4 : 0)
            Spacer(minLength: 0)
        }
        .padding(.leading, hasGlyph ? -Self.edgeInset : 0)
        .padding(.top, hasGlyph ? 0 : 6)
        .accessibilityIdentifier("message-actions-\(anchorID)")
    }

    private var time: some View {
        Text(verbatim: MessageTimestampFormatter.string(epochMs: footer.timestamp))
            .font(.caption2.monospacedDigit())
            .foregroundStyle(theme.textHint)
            .accessibilityIdentifier("message-time-\(anchorID)")
    }

    private func glyph(_ systemName: String, tint: Color? = nil) -> some View {
        Image(systemName: systemName)
            .font(.footnote)
            .foregroundStyle(tint ?? theme.textSecondary)
            .frame(width: Self.glyphSize, height: Self.glyphSize)
            .contentShape(Rectangle())
    }

    @ViewBuilder
    private var copyButton: some View {
        if let text = footer.copyText {
            Button {
                // Explicit MainActor hop: keeps the @MainActor pasteboard
                // call valid regardless of the SDK's Button-action isolation.
                let pasteboard = pasteboard
                let targetID = anchorID
                Task { @MainActor in
                    pasteboard.copy(text)
                    copiedAnchorID = targetID
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    if copiedAnchorID == targetID {
                        copiedAnchorID = nil
                    }
                }
            } label: {
                glyph(showCopied ? "checkmark" : "doc.on.doc", tint: showCopied ? theme.success : nil)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(showCopied ? "Copied" : "Copy"))
            .accessibilityIdentifier("message-copy-\(anchorID)")
        }
    }

    @ViewBuilder
    private var shareButton: some View {
        if canShare {
            Button {
                handlers?.shareTurn(anchorID)
            } label: {
                glyph("square.and.arrow.up")
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Share"))
            .accessibilityIdentifier("message-share-\(anchorID)")
        }
    }

    @ViewBuilder
    private var detailsButton: some View {
        if canShowDetails {
            Button {
                handlers?.showDetails(footer.detailLabels)
            } label: {
                glyph("info.circle")
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Message details"))
            .accessibilityIdentifier("message-info-\(anchorID)")
        }
    }
}

/// Time of day only, always 24-hour: the row stays short, and the date is
/// rarely what a reader wants from it. Cached on the main actor so scrolling
/// never allocates a `DateFormatter` or re-parses the ICU template per row.
@MainActor
private enum MessageTimestampFormatter {
    private static var cachedLocale: Locale?
    private static var cachedTimeZone: TimeZone?
    private static let formatter = DateFormatter()

    static func string(epochMs: Int) -> String {
        let locale = Locale.current
        let timeZone = TimeZone.current
        if cachedLocale != locale || cachedTimeZone != timeZone {
            cachedLocale = locale
            cachedTimeZone = timeZone
            formatter.locale = locale
            formatter.timeZone = timeZone
            formatter.setLocalizedDateFormatFromTemplate("HHmm")
        }
        return formatter.string(from: Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000))
    }
}
