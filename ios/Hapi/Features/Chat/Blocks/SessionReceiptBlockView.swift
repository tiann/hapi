import HapiProtocol
import HapiUI
import SwiftUI

/// A peer's reply the hub posted into this session (web `SessionReceiptCard`):
/// the peer's name opens its chat, the reply renders as Markdown.
struct SessionReceiptBlockView: View {
    let id: String
    let receipt: SessionReceipt

    @ChatStoredState private var earlierOpen: Bool
    @ChatStoredState private var expanded: Bool
    @Environment(\.hapiOpenURL) private var openURL
    @Environment(\.hapiTheme) private var theme

    init(id: String, receipt: SessionReceipt) {
        self.id = id
        self.receipt = receipt
        _earlierOpen = ChatStoredState(wrappedValue: false, id: id, field: "receiptEarlier")
        _expanded = ChatStoredState(wrappedValue: false, id: id, field: "receiptExpanded")
    }

    /// Longer replies start folded: the agent usually sums them up right below (web `isLongReply`).
    static func isLong(_ text: String) -> Bool {
        text.utf16.count > 600 || text.utf16.lazy.filter { $0 == 10 }.count >= 10
    }

    /// Files the reply names are in the peer's workspace, not in the open session's.
    static func peerURL(_ url: URL, sessionId: String) -> URL {
        guard var link = FilePathLink(url: url) else { return url }
        link.sessionId = sessionId
        return link.url ?? url
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(receipt.unanswered.enumerated()), id: \.offset) { _, outcome in
                    Text(verbatim: Self.description(of: outcome))
                        .font(.footnote)
                        .foregroundStyle(theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                replies
                    .environment(\.hapiOpenURL, HapiOpenURLAction { [openURL, sessionId = receipt.childSessionId] url in
                        openURL(Self.peerURL(url, sessionId: sessionId))
                    })
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityIdentifier("session-receipt-\(id)")
    }

    private var header: some View {
        Button {
            if let url = SessionPathLink(sessionId: receipt.childSessionId).url { openURL(url) }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.turn.down.right")
                    .foregroundStyle(theme.textSecondary)
                Text(verbatim: receipt.childName)
                    .fontWeight(.medium)
                    .foregroundStyle(theme.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if receipt.covers > 1 {
                    Text("answers \(receipt.covers) messages")
                        .font(.caption)
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
                Image(systemName: "chevron.right")
                    .font(.caption)
                    .foregroundStyle(theme.textSecondary)
            }
            .font(.footnote)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Reply from \(receipt.childName)"))
        .accessibilityIdentifier("session-receipt-open-\(id)")
    }

    @ViewBuilder
    private var replies: some View {
        let earlier = receipt.replies.dropLast()
        if !earlier.isEmpty {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { earlierOpen.toggle() }
            } label: {
                Label(
                    String(localized: "Earlier replies (\(earlier.count))"),
                    systemImage: earlierOpen ? "chevron.down" : "chevron.right"
                )
                .font(.footnote)
                .foregroundStyle(theme.textSecondary)
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(earlierOpen ? "Expanded" : "Collapsed")
            if earlierOpen {
                ForEach(Array(earlier.enumerated()), id: \.offset) { _, reply in
                    ReceiptReplyBody(reply: reply)
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) { theme.divider.frame(width: 2) }
                }
            }
        }
        if let latest = receipt.replies.last {
            let foldable = Self.isLong(latest.text)
            if foldable, !expanded {
                ReceiptReplyBody(reply: latest)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxHeight: 168, alignment: .top)
                    .mask {
                        LinearGradient(
                            stops: [.init(color: .black, location: 0.6), .init(color: .clear, location: 1)],
                            startPoint: .top, endPoint: .bottom
                        )
                    }
                    // What is cut off still takes touches; one tap opens the reply instead.
                    .allowsHitTesting(false)
                    .contentShape(Rectangle())
                    .onTapGesture { expanded = true }
            } else {
                ReceiptReplyBody(reply: latest)
            }
            if foldable {
                Button { expanded.toggle() } label: {
                    Text(expanded ? "Show less" : "Show more")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(theme.textSecondary)
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            }
        }
    }

    static func description(of outcome: SessionReceipt.Unanswered) -> String {
        switch outcome {
        case .noReply: String(localized: "A message got no reply.")
        case .canceled: String(localized: "A message was canceled before it ran.")
        case .died(let reason): String(localized: "The session ended before finishing (\(reason)).")
        }
    }
}

private struct ReceiptReplyBody: View {
    let reply: SessionReceipt.Reply
    @Environment(\.hapiTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            CachedMarkdownView(markdown: reply.text)
            if reply.truncated {
                Text("The rest of the reply was too long to quote.")
                    .font(.caption)
                    .foregroundStyle(theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
