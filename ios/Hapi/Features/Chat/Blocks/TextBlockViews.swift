import HapiClient
import HapiProtocol
import HapiUI
import SwiftUI

// MARK: - User bubble

/// Operator prompt: right-aligned bubble. Whitespace is preserved and the
/// text is NOT rendered as markdown — matching the web user bubble and the
/// Android port. Image attachments with a `previewUrl` render as thumbnails
/// (decoded off-main; also covers web-sent attachments), everything else as
/// filename chips (`AttachmentPreviewView`, A-M3f); a failed optimistic row
/// gets a "Not delivered" hint that retries the send when the interaction
/// engine is present (A-M3a).
struct UserTextBlockView: View {
    let block: UserTextBlock
    private let preview: MessageTextPage
    /// Preview of `translatedFrom` (what the user typed); nil when the hub
    /// did not translate this prompt.
    private let originalPreview: MessageTextPage?
    /// Translated prompt: false shows what the user typed (web default),
    /// true the English sent to the agent. Survives cell recycling.
    @ChatStoredState private var showsSentText: Bool

    @Environment(\.chatInteractions) private var interactions
    @Environment(\.hapiTypography) private var typography
    @Environment(\.openChatMessage) private var openMessage

    init(block: UserTextBlock) {
        self.block = block
        preview = .preview(block.text)
        originalPreview = block.translatedFrom.map { .preview($0) }
        _showsSentText = ChatStoredState(wrappedValue: false, id: block.id, field: "showsSentText")
    }

    /// The text the bubble shows — also what "View full message" opens.
    private var visibleText: String {
        if let original = block.translatedFrom, !showsSentText { return original }
        return block.text
    }

    private var visiblePreview: MessageTextPage {
        if let originalPreview, !showsSentText { return originalPreview }
        return preview
    }

    var body: some View {
        let text = visibleText
        let preview = visiblePreview
        HStack(alignment: .bottom, spacing: 0) {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 2) {
                VStack(alignment: .leading, spacing: 8) {
                    if !text.isEmpty {
                        Text(verbatim: preview.text)
                            .font(typography.bodyFont)
                            .lineSpacing(typography.bodyLineSpacing)
                            .lineLimit(preview.end < text.endIndex ? MessageTextPage.previewLines : nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                        if preview.end < text.endIndex {
                            Button {
                                var shown = block
                                shown.text = text
                                openMessage?(shown)
                            } label: {
                                Label("View full message", systemImage: "doc.text")
                                    .font(.footnote)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityIdentifier("message-full-\(block.id)")
                        }
                    }
                    if let attachments = block.attachments, !attachments.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(attachments, id: \.id) { attachment in
                                AttachmentPreviewView(attachment: attachment)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(.tint.opacity(0.16))
                .clipShape(
                    .rect(
                        topLeadingRadius: 16,
                        bottomLeadingRadius: 16,
                        bottomTrailingRadius: 4,
                        topTrailingRadius: 16
                    )
                )
                if block.translatedFrom != nil {
                    // Web `HappyUserMessage` caption: what the agent got is
                    // one tap away.
                    Button {
                        showsSentText.toggle()
                    } label: {
                        let action = showsSentText
                            ? String(localized: "Show original")
                            : String(localized: "Show English sent to agent")
                        Text(verbatim: "\(String(localized: "Translated")) · \(action)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.trailing, 4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(showsSentText ? .isSelected : [])
                    .accessibilityIdentifier("message-translation-\(block.id)")
                }
                if block.status == "failed" {
                    if let interactions, let retryLocalId = block.localId {
                        Button {
                            interactions.retryFailedMessage(localId: retryLocalId)
                        } label: {
                            Text("Not delivered — tap to retry")
                                .font(.caption2)
                                .foregroundStyle(.red)
                                .padding(.trailing, 4)
                        }
                        .buttonStyle(.plain)
                    } else {
                        Text("Not delivered")
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .padding(.trailing, 4)
                    }
                }
            }
        }
    }
}

// MARK: - Agent prose

/// Assistant prose: full-width markdown through the shared M2e renderer.
struct AgentTextBlockView: View {
    let block: AgentTextBlock
    var isStreaming: Bool = false

    var body: some View {
        CachedMarkdownView(markdown: block.text, isStreaming: isStreaming)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Extended thinking: collapsed to a subdued one-liner, expanding in place to
/// the full reasoning markdown (still subdued — it is meta-content).
struct AgentReasoningBlockView: View {
    let block: AgentReasoningBlock
    let isStreaming: Bool
    @ChatStoredState private var expanded: Bool

    init(block: AgentReasoningBlock, isStreaming: Bool = false) {
        self.block = block
        self.isStreaming = isStreaming
        let defaultExpanded = UserDefaults.standard.bool(forKey: ReadingPrefs.autoExpandReasoningKey)
        _expanded = ChatStoredState(wrappedValue: defaultExpanded, id: block.id, field: "expanded")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    expanded.toggle()
                }
            } label: {
                Label(
                    expanded ? String(localized: "Reasoning") : String(localized: "Reasoning…"),
                    systemImage: expanded ? "chevron.down" : "chevron.right"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            if expanded {
                CachedMarkdownView(markdown: block.text, isStreaming: isStreaming)
                    .opacity(0.75)
                    .padding(.leading, 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Event rows

/// Compact centered status row for the `'event'` family (limits, compaction,
/// switches, errors, turn duration, …); wording via `eventPresentation`.
struct AgentEventBlockView: View {
    let block: AgentEventBlock
    @ChatStoredState private var expanded: Bool

    init(block: AgentEventBlock) {
        self.block = block
        _expanded = ChatStoredState(wrappedValue: false, id: block.id, field: "expanded")
    }

    var body: some View {
        if let compact = compactionPresentation(block.event), compact.hasSummary || compact.tokenDelta != nil {
            CompactionSummaryCard(id: block.id, presentation: compact, expanded: $expanded)
        } else {
            let presentation = eventPresentation(block.event)
            Text([presentation.icon, presentation.text].compactMap { $0 }.joined(separator: " "))
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 24)
                .padding(.vertical, 2)
        }
    }
}

struct CompactionSummaryCard: View {
    let id: String
    let presentation: CompactionPresentation
    @Binding var expanded: Bool

    private var header: some View {
        HStack {
            Text(verbatim: "📦 \(presentation.title)")
                .fixedSize(horizontal: false, vertical: true)
            if presentation.hasSummary {
                Spacer(minLength: 4)
                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    .accessibilityHidden(true)
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: "📦 \(presentation.title)"))
        .accessibilityIdentifier("compaction-header-\(id)")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if presentation.hasSummary {
                Button { expanded.toggle() } label: { header.frame(minHeight: 44) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("compaction-toggle-\(id)")
                    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            } else {
                header
            }
            if presentation.hasSummary && expanded {
                CachedMarkdownView(markdown: presentation.summary)
                    .accessibilityIdentifier("compaction-summary-\(id)")
            }
        }
        .padding(12)
        .background(.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(.secondary.opacity(0.2)))
    }
}

// MARK: - CLI output

/// `<local-command-stdout>` / slash-command echo: terminal-styled monospace
/// panel (no header chrome — this is transcript, not a code sample).
struct CliOutputBlockView: View {
    let block: CliOutputBlock

    var body: some View {
        TerminalTextView(text: block.text)
    }
}

/// Shared terminal-look panel (cli output + tool stdout).
struct TerminalTextView: View {
    let text: String
    var isError = false

    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(text)
                .font(typography.codeFont)
                .lineSpacing(typography.codeLineSpacing)
                .foregroundStyle(isError ? AnyShapeStyle(theme.danger) : AnyShapeStyle(theme.textPrimary))
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
