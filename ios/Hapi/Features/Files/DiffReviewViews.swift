import HapiClient
import HapiUI
import SwiftUI

// MARK: - Inline Diff Review Comment Sheet

/// Modal sheet to add, edit, or remove an inline code review comment on a diff line.
struct DiffReviewCommentSheet: View {
    let selection: DiffLineSelection
    let path: String
    let staged: Bool
    let existing: DiffReviewComment?
    let onSave: (String) -> Void
    let onDelete: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @FocusState private var editorFocused: Bool

    init(
        selection: DiffLineSelection,
        path: String,
        staged: Bool,
        existing: DiffReviewComment?,
        onSave: @escaping (String) -> Void,
        onDelete: (() -> Void)?
    ) {
        self.selection = selection
        self.path = path
        self.staged = staged
        self.existing = existing
        self.onSave = onSave
        self.onDelete = onDelete
        _text = State(initialValue: existing?.comment ?? "")
    }

    private var trimmed: String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(path)
                            .font(.caption.monospaced().weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Text("Line \(selection.lineNumber, specifier: "%lld")")
                            .font(.caption.monospaced().weight(.semibold))
                            .foregroundStyle(.tint)
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(selection.snippet)
                            .font(.caption.monospaced())
                            .foregroundStyle(.primary)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .background(.fill.tertiary, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Review comment")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    TextEditor(text: $text)
                        .focused($editorFocused)
                        .font(.body)
                        .frame(minHeight: 110)
                        .padding(6)
                        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(.separator, lineWidth: 0.5)
                        )
                }

                if existing != nil, let onDelete {
                    Button(role: .destructive) {
                        onDelete()
                        dismiss()
                    } label: {
                        Label("Delete Comment", systemImage: "trash")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                }

                Spacer(minLength: 0)
            }
            .padding(16)
            .navigationTitle(existing == nil ? "Add Comment" : "Edit Comment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        onSave(trimmed)
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(trimmed.isEmpty)
                }
            }
            .onAppear {
                editorFocused = true
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Floating Review Drafts Bar & Summary Sheet

typealias DiffReviewPromptSender = @MainActor (String) async -> (accepted: Bool, sessionId: String)

/// Sticky bottom bar shown across Files and File Viewer whenever inline diff
/// review comments are queued for the session.
struct DiffReviewBar: View {
    let session: HubSession
    let sessionId: String
    let onSendReviewPrompt: DiffReviewPromptSender?

    @State private var summaryOpen = false

    private var comments: [DiffReviewComment] {
        session.diffReview.comments(forSession: sessionId)
    }

    private var isSending: Bool {
        session.diffReview.isSending(sessionId: sessionId)
    }

    var body: some View {
        if !comments.isEmpty {
            controls
        }
    }

    private var controls: some View {
        HStack(spacing: 10) {
            Button {
                summaryOpen = true
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "text.bubble.fill")
                        .foregroundStyle(.tint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(comments.count, specifier: "%lld") review comments")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                        if session.diffReview.sendFailed(sessionId: sessionId) {
                            Text("Request failed")
                                .font(.caption)
                                .foregroundStyle(.red)
                        }
                    }
                }
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Spacer(minLength: 8)

            Button {
                send()
            } label: {
                Label("Send", systemImage: "paperplane.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.tint, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .opacity(isSending ? 0.5 : 1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.regularMaterial)
        .overlay(alignment: .top) { Divider() }
        .sheet(isPresented: $summaryOpen) {
            DiffReviewSummarySheet(
                comments: comments,
                isSending: isSending,
                onDelete: { session.diffReview.delete(id: $0, sessionId: sessionId) },
                onClearAll: { session.diffReview.clear(sessionId: sessionId) },
                onSend: {
                    summaryOpen = false
                    send()
                }
            )
        }
    }

    private func send() {
        Task {
            await session.sendDiffReview(sessionId: sessionId, via: onSendReviewPrompt)
        }
    }
}

private struct DiffReviewSummarySheet: View {
    let comments: [DiffReviewComment]
    let isSending: Bool
    let onDelete: (String) -> Void
    let onClearAll: () -> Void
    let onSend: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(comments) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(item.path)
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Text("Line \(item.lineNumber, specifier: "%lld")")
                                .font(.caption.monospaced())
                                .foregroundStyle(.tint)
                        }
                        Text(item.comment)
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                    .swipeActions(edge: .trailing) {
                        Button("Delete", role: .destructive) {
                            onDelete(item.id)
                        }
                    }
                }
            }
            .navigationTitle("Review Comments")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Clear All", role: .destructive) {
                        onClearAll()
                        dismiss()
                    }
                    .disabled(comments.isEmpty)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send") {
                        onSend()
                    }
                    .fontWeight(.semibold)
                    .disabled(comments.isEmpty || isSending)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Line-Numbered Focusable Code File View

/// Line-numbered, syntax-highlighted code viewer used when a citation specifies
/// `focusLine`, enabling `ScrollViewReader` to scroll straight to and highlight
/// the target line.
struct FocusedCodeFileView: View {
    let language: String?
    let code: String
    let focusLine: Int

    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiSyntaxHighlighter) private var highlighter
    @State private var highlightedLines: [AttributedString]?

    private var rawLines: [String] {
        code.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    }

    private var gutterDigits: Int {
        max(2, String(max(1, rawLines.count)).count)
    }

    private var highlightID: String {
        "\(language ?? "text")|\(theme.isDark ? "d" : "l")|\(code.count)|\(code.hashValue)"
    }

    var body: some View {
        let lines = rawLines
        let digits = gutterDigits
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, rawLine in
                let lineNumber = index + 1
                let isFocused = lineNumber == focusLine
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(paddedNumber(lineNumber, width: digits))
                        .font(typography.captionMonoFont)
                        .foregroundStyle(isFocused ? theme.link : theme.textHint)
                        .fixedSize()
                    Group {
                        if let highlightedLines, index < highlightedLines.count {
                            Text(highlightedLines[index])
                        } else {
                            Text(rawLine)
                                .foregroundStyle(theme.textPrimary)
                        }
                    }
                    .font(typography.codeFont)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, max(2, typography.codeLineSpacing / 2))
                .background(isFocused ? theme.link.opacity(0.16) : Color.clear)
                .overlay(alignment: .leading) {
                    if isFocused {
                        Rectangle()
                            .fill(theme.link)
                            .frame(width: 3)
                    }
                }
                .id(lineNumber)
            }
        }
        .padding(.vertical, 8)
        .background(theme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .task(id: highlightID) {
            guard let full = await highlighter.highlightAsync(code, language: language, dark: theme.isDark) else {
                highlightedLines = nil
                return
            }
            let split = Self.splitAttributedLines(full)
            highlightedLines = split.count == rawLines.count ? split : nil
        }
    }

    private func paddedNumber(_ number: Int, width: Int) -> String {
        let digits = String(number)
        if digits.count >= width { return digits }
        return String(repeating: " ", count: width - digits.count) + digits
    }

    private static func splitAttributedLines(_ attributed: AttributedString) -> [AttributedString] {
        var result: [AttributedString] = []
        var lineStart = attributed.startIndex
        var cursor = attributed.startIndex
        while cursor < attributed.endIndex {
            if attributed.characters[cursor] == "\n" {
                result.append(AttributedString(attributed[lineStart..<cursor]))
                cursor = attributed.characters.index(after: cursor)
                lineStart = cursor
            } else {
                cursor = attributed.characters.index(after: cursor)
            }
        }
        result.append(AttributedString(attributed[lineStart..<attributed.endIndex]))
        return result
    }
}
