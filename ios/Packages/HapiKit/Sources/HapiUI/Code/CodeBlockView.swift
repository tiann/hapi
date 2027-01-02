import SwiftUI

/// Fenced code block: rounded container with a header (language chip + copy
/// button) and monospaced body. The body scrolls horizontally by default;
/// `wrap: true` fits it to the available width instead. Highlighting runs off
/// the main thread through the injected `SyntaxHighlighting` engine and is
/// applied when ready; until then (or when the engine declines) the code
/// renders as plain text.
///
/// Unsupported fence languages the web renders specially (mermaid, math)
/// deliberately fall back to this view per the v1 plan.
public struct CodeBlockView: View {
    public let language: String?
    public let code: String
    /// When true (an unclosed streaming fence), keep plain monospaced text and
    /// skip invoking the syntax highlighter until the fence closes.
    public let deferHighlighting: Bool
    private let wrap: Bool

    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiSyntaxHighlighter) private var highlighter
    @Environment(\.hapiPasteboard) private var pasteboard

    /// Keyed by `highlightID` so a recycled hosting cell never shows another
    /// code block's highlighted text or copied checkmark.
    @State private var highlighted: (id: String, text: AttributedString)?
    @State private var copiedHighlightID: String?

    private var showCopied: Bool { copiedHighlightID == highlightID }

    public init(language: String?, code: String, deferHighlighting: Bool = false, wrap: Bool = false) {
        self.wrap = wrap
        self.language = language
        self.code = code
        self.deferHighlighting = deferHighlighting
    }

    private var displayLanguage: String {
        guard let language, !language.isEmpty else { return "text" }
        return language.lowercased()
    }

    /// Recompute highlighting when content, deferral state, or palette changes.
    private var highlightID: String {
        "\(displayLanguage)|\(theme.isDark ? "d" : "l")|\(deferHighlighting ? "s" : "f")|\(code.count)|\(code.hashValue)"
    }

    public var body: some View {
        let currentID = highlightID
        let cached = deferHighlighting ? nil : highlighter.cachedHighlight(code, language: language, dark: theme.isDark)
        let resolved: AttributedString? = deferHighlighting
            ? nil
            : (cached ?? (highlighted?.id == currentID ? highlighted?.text : nil))
        let taskID = (deferHighlighting || cached != nil) ? "" : currentID
        VStack(alignment: .leading, spacing: 0) {
            header
            let source = Group {
                if let resolved {
                    Text(resolved)
                } else {
                    Text(verbatim: code)
                }
            }
            .font(typography.codeFont)
            .lineSpacing(typography.codeLineSpacing)
            .foregroundStyle(theme.textPrimary)
            .textSelection(.enabled)
            .padding(12)
            if wrap {
                source.fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView(.horizontal, showsIndicators: false) { source }
            }
        }
        .background(theme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .task(id: taskID) {
            guard !taskID.isEmpty else { return }
            let result = await highlighter.highlightAsync(
                code,
                language: language,
                dark: theme.isDark
            )
            guard !Task.isCancelled else { return }
            if let result {
                highlighted = (currentID, result)
            } else if highlighted != nil {
                highlighted = nil
            }
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text(displayLanguage)
                .font(typography.captionMonoFont)
                .foregroundStyle(theme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 12)
            Button {
                // Explicit MainActor hop: keeps the @MainActor pasteboard
                // call valid regardless of the SDK's Button-action isolation.
                let pasteboard = pasteboard
                let code = code
                let targetID = highlightID
                Task { @MainActor in
                    pasteboard.copy(code)
                    copiedHighlightID = targetID
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    if copiedHighlightID == targetID {
                        copiedHighlightID = nil
                    }
                }
            } label: {
                Image(systemName: showCopied ? "checkmark" : "doc.on.doc")
                    .font(typography.captionFont)
                    .frame(minWidth: 44, minHeight: 44)
                    .foregroundStyle(showCopied ? theme.success : theme.textSecondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(showCopied ? "Copied" : "Copy code"))
        }
        .padding(.horizontal, 12)
        .background(theme.codeHeaderBackground)
    }
}
