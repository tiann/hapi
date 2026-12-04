import HapiClient
import HapiProtocol
import HapiUI
import SwiftUI
import UIKit

/// Single-file viewer (A-M4a), the iOS take on web `file.tsx` / Android
/// `FileViewerScreen`: diff mode (raw `git-diff-file` stdout through
/// HapiUI's `UnifiedDiffParser` + `DiffTextView`, staged/unstaged toggle, and
/// tap-to-comment inline code review drafts) ⇄ full mode (`CodeBlockView` or
/// `FocusedCodeFileView` when a citation carries `focusLine`, with scroll-to-line
/// and highlight; markdown gets a Source/Preview toggle over `MarkdownView`;
/// images decode via `UIImage(data:)`).
struct FileViewerView: View {
    private let session: HubSession
    private let sessionId: String
    private let onSendReviewPrompt: ((String) -> Void)?
    @State private var model: FileViewerModel
    @State private var selectedDiffLine: DiffLineSelection?
    @State private var scrollToFocusTrigger = 0
    @Environment(\.dismiss) private var dismiss

    init(
        session: HubSession,
        route: FileViewerRoute,
        onSendReviewPrompt: ((String) -> Void)? = nil
    ) {
        self.session = session
        self.sessionId = route.sessionId
        self.onSendReviewPrompt = onSendReviewPrompt
        _model = State(initialValue: FileViewerModel(
            sessionId: route.sessionId,
            path: route.path,
            initialStaged: route.staged,
            initialMode: route.mode,
            focusLine: route.line,
            requester: session.api,
            hasRenderableDiff: { !UnifiedDiffParser.parse($0).isEmpty }
        ))
    }

    private var sessionReviewComments: [DiffReviewComment] {
        session.diffReview.comments(forSession: sessionId)
    }

    private var fileCommentedLineKeys: Set<String> {
        session.diffReview.commentedLineKeys(
            forSession: sessionId,
            path: model.path,
            staged: model.staged
        )
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    modeToggleRow
                    switch model.mode {
                    case .diff:
                        diffContent
                    case .file:
                        fileContent
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onChange(of: isTextReadyForFocus) { _, ready in
                if ready, let line = model.focusLine {
                    DispatchQueue.main.async {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo(line, anchor: .center)
                        }
                    }
                }
            }
            .onChange(of: scrollToFocusTrigger) {
                if let line = model.focusLine {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(line, anchor: .center)
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !sessionReviewComments.isEmpty {
                DiffReviewBar(
                    comments: sessionReviewComments,
                    onSend: sendReviewComments,
                    onDelete: { id in
                        session.diffReview.delete(id: id, sessionId: sessionId)
                    },
                    onClearAll: {
                        session.diffReview.clear(sessionId: sessionId)
                    }
                )
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(model.fileName)
                        .font(.headline)
                        .lineLimit(1)
                    Text(formatFileMetadata(size: model.sizeBytes, modified: model.modifiedAt) ?? model.path)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                actionsMenu
            }
        }
        .sheet(item: $selectedDiffLine) { selection in
            let kind = reviewLineKind(for: selection.line.kind)
            let existing = session.diffReview.comment(
                forSession: sessionId,
                path: model.path,
                staged: model.staged,
                lineNumber: selection.lineNumber,
                lineKind: kind
            )
            DiffReviewCommentSheet(
                selection: selection,
                path: model.path,
                staged: model.staged,
                existing: existing,
                onSave: { commentText in
                    session.diffReview.upsert(
                        DiffReviewComment(
                            id: existing?.id ?? UUID().uuidString,
                            path: model.path,
                            staged: model.staged,
                            lineNumber: selection.lineNumber,
                            lineKind: kind,
                            hunkHeader: selection.hunkHeader,
                            snippet: selection.snippet,
                            comment: commentText
                        ),
                        sessionId: sessionId
                    )
                },
                onDelete: existing.map { existingComment in
                    {
                        session.diffReview.delete(id: existingComment.id, sessionId: sessionId)
                    }
                }
            )
        }
        .onAppear {
            model.start()
        }
    }

    private var isTextReadyForFocus: Bool {
        guard model.mode == .file, model.focusLine != nil, !model.markdownPreview else { return false }
        if case .text = model.content { return true }
        return false
    }

    private func reviewLineKind(for kind: DiffLine.Kind) -> DiffReviewLineKind {
        switch kind {
        case .addition: .addition
        case .deletion: .deletion
        case .context, .noNewlineMarker: .context
        }
    }

    private func sendReviewComments() {
        let comments = sessionReviewComments
        let prompt = DiffReviewStore.formatReviewPrompt(comments)
        guard !prompt.isEmpty else { return }
        session.diffReview.clear(sessionId: sessionId)
        if let onSendReviewPrompt {
            onSendReviewPrompt(prompt)
        } else {
            let api = session.api
            let sessionId = self.sessionId
            Task {
                _ = try? await api.sendMessage(sessionId: sessionId, text: prompt)
            }
            dismiss()
        }
    }

    // MARK: - Chrome

    private var actionsMenu: some View {
        Menu {
            Button {
                UIPasteboard.general.string = model.path
            } label: {
                Label("Copy Path", systemImage: "doc.on.doc")
            }
            if case .text(let text, _, _) = model.content {
                Button {
                    UIPasteboard.general.string = text
                } label: {
                    Label("Copy Contents", systemImage: "doc.on.clipboard")
                }
            }
            Button {
                model.refresh()
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .accessibilityLabel("File actions")
    }

    /// Diff ⇄ File chips, the staged side toggle, the markdown
    /// Source/Preview toggle, and the tappable citation line chip — only the
    /// applicable controls show (Android `ModeToggleRow` parity).
    @ViewBuilder
    private var modeToggleRow: some View {
        let hasDiff = isDiffReady
        let isMarkdownText = isMarkdownTextContent
        if hasDiff || isMarkdownText || model.focusLine != nil {
            HStack(spacing: 6) {
                if hasDiff {
                    ModeChip(label: String(localized: "Diff"), selected: model.mode == .diff) {
                        model.setMode(.diff)
                    }
                    ModeChip(label: String(localized: "File"), selected: model.mode == .file) {
                        model.setMode(.file)
                    }
                }
                if hasDiff && model.mode == .diff {
                    Text(verbatim: "·").foregroundStyle(.secondary)
                    ModeChip(label: String(localized: "Unstaged"), selected: !model.staged) {
                        model.setStaged(false)
                    }
                    ModeChip(label: String(localized: "Staged"), selected: model.staged) {
                        model.setStaged(true)
                    }
                }
                if isMarkdownText && model.mode == .file {
                    if hasDiff {
                        Text(verbatim: "·").foregroundStyle(.secondary)
                    }
                    ModeChip(label: String(localized: "Source"), selected: !model.markdownPreview) {
                        model.setMarkdownPreview(false)
                    }
                    ModeChip(label: String(localized: "Preview"), selected: model.markdownPreview) {
                        model.setMarkdownPreview(true)
                    }
                }
                if let line = model.focusLine {
                    Button {
                        if model.mode != .file { model.setMode(.file) }
                        if model.markdownPreview { model.setMarkdownPreview(false) }
                        scrollToFocusTrigger += 1
                    } label: {
                        Text("Line \(line, specifier: "%lld")")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.tint)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.tint.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
                Spacer(minLength: 0)
            }
        }
    }

    private var isDiffReady: Bool {
        if case .ready = model.diff { return true }
        return false
    }

    private var isMarkdownTextContent: Bool {
        if case .text(_, _, let isMarkdown) = model.content { return isMarkdown }
        return false
    }

    // MARK: - Content

    @ViewBuilder
    private var diffContent: some View {
        switch model.diff {
        case .loading:
            LoadingBlock()
        case .empty:
            HintBlock(text: String(localized: "No changes in this file"))
        case .failed(let message):
            HintBlock(text: LocalizedNoticeMapper.map(message))
        case .ready(let unifiedDiff):
            VStack(alignment: .leading, spacing: 6) {
                Text("Tap any line to add a review comment")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 4)
                ParsedDiffView(
                    unifiedDiff: unifiedDiff,
                    commentedLineKeys: fileCommentedLineKeys,
                    onSelectLine: { selection in
                        selectedDiffLine = selection
                    }
                )
            }
        }
    }

    @ViewBuilder
    private var fileContent: some View {
        switch model.content {
        case .loading:
            LoadingBlock()
        case .failed(let message):
            HintBlock(text: LocalizedNoticeMapper.map(message))
        case .empty:
            HintBlock(text: String(localized: "This file is empty"))
        case .binary:
            HintBlock(text: String(localized: "Binary file — no preview available"))
        case .image(let data, _):
            if let image = UIImage(data: data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel(model.fileName)
            } else {
                // SVG and other formats UIImage can't decode.
                HintBlock(text: String(localized: "Preview not available for this image format"))
            }
        case .text(let text, let language, let isMarkdown):
            if isMarkdown && model.markdownPreview {
                MarkdownView(markdown: text)
                    // The outer viewer already supplies 12pt on each side.
                    .hapiReadingColumn(horizontalInset: 4)
            } else if let focusLine = model.focusLine {
                FocusedCodeFileView(language: language, code: text, focusLine: focusLine)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                CodeBlockView(language: language, code: text)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}

/// Parses once per diff text (off the render path) and renders the shared
/// `DiffTextView`.
private struct ParsedDiffView: View {
    let unifiedDiff: String
    let commentedLineKeys: Set<String>
    let onSelectLine: (DiffLineSelection) -> Void
    @State private var files: [DiffFile]?

    var body: some View {
        Group {
            if let files {
                DiffTextView(
                    files: files,
                    commentedLineKeys: commentedLineKeys,
                    onSelectLine: onSelectLine
                )
            } else {
                LoadingBlock()
            }
        }
        .task(id: unifiedDiff) {
            files = UnifiedDiffParser.parse(unifiedDiff)
        }
    }
}

private struct ModeChip: View {
    let label: String
    let selected: Bool
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(selected ? Color.white : Color.secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(selected ? AnyShapeStyle(.tint) : AnyShapeStyle(.quaternary), in: Capsule())
        }
        .buttonStyle(.plain)
    }
}

private struct LoadingBlock: View {
    var body: some View {
        HStack {
            Spacer(minLength: 0)
            ProgressView()
                .padding(.top, 48)
            Spacer(minLength: 0)
        }
    }
}

private struct HintBlock: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 16)
    }
}
