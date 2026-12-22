import SwiftUI

/// Context passed when the user taps a diff line for inline review commenting.
public struct DiffLineSelection: Identifiable, Equatable, Sendable {
    public let id: String
    public let filePath: String
    public let hunkHeader: String
    public let line: DiffLine
    public let lineNumber: Int
    public let snippet: String

    public init(
        filePath: String,
        hunkHeader: String,
        line: DiffLine,
        lineNumber: Int,
        snippet: String
    ) {
        self.id = "\(filePath)|\(lineNumber)|\(DiffTextView.lineKindKey(line.kind))"
        self.filePath = filePath
        self.hunkHeader = hunkHeader
        self.line = line
        self.lineNumber = lineNumber
        self.snippet = snippet
    }
}

/// Unified-diff renderer: per-line rows with a two-column line-number gutter,
/// `+`/`-` colored backgrounds, hunk headers, file headers with +/- stats,
/// horizontal scrolling, optional tap-to-comment inline review hooks, and an
/// optional compact mode that shows the first N rows with an expand control.
public struct DiffTextView: View {
    public let files: [DiffFile]
    public let compact: Bool
    public let compactLineLimit: Int
    /// Keys (`DiffTextView.lineKey(lineNumber:kind:)`) that currently have
    /// inline review comments attached.
    public let commentedLineKeys: Set<String>
    /// Optional line tap handler for inline code review commenting.
    public let onSelectLine: ((DiffLineSelection) -> Void)?

    @State private var expanded = false
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography

    public init(
        files: [DiffFile],
        compact: Bool = false,
        compactLineLimit: Int = 12,
        commentedLineKeys: Set<String> = [],
        onSelectLine: ((DiffLineSelection) -> Void)? = nil
    ) {
        self.files = files
        self.compact = compact
        self.compactLineLimit = compactLineLimit
        self.commentedLineKeys = commentedLineKeys
        self.onSelectLine = onSelectLine
    }

    public init(
        file: DiffFile,
        compact: Bool = false,
        compactLineLimit: Int = 12,
        commentedLineKeys: Set<String> = [],
        onSelectLine: ((DiffLineSelection) -> Void)? = nil
    ) {
        self.init(
            files: [file],
            compact: compact,
            compactLineLimit: compactLineLimit,
            commentedLineKeys: commentedLineKeys,
            onSelectLine: onSelectLine
        )
    }

    /// Parses `unifiedDiff` and renders every file it contains.
    public init(
        unifiedDiff: String,
        compact: Bool = false,
        compactLineLimit: Int = 12,
        commentedLineKeys: Set<String> = [],
        onSelectLine: ((DiffLineSelection) -> Void)? = nil
    ) {
        self.init(
            files: UnifiedDiffParser.parse(unifiedDiff),
            compact: compact,
            compactLineLimit: compactLineLimit,
            commentedLineKeys: commentedLineKeys,
            onSelectLine: onSelectLine
        )
    }

    public nonisolated static func lineKindKey(_ kind: DiffLine.Kind) -> String {
        switch kind {
        case .addition: "addition"
        case .deletion: "deletion"
        case .context: "context"
        case .noNewlineMarker: "marker"
        }
    }

    public nonisolated static func lineKey(lineNumber: Int, kind: DiffLine.Kind) -> String {
        "\(lineNumber):\(lineKindKey(kind))"
    }

    // MARK: Rows

    private enum RowKind {
        case fileHeader(DiffFile)
        case hunkHeader(String)
        case line(DiffLine, selection: DiffLineSelection?)
        case binaryNote
    }

    private struct Row: Identifiable {
        let id: Int
        let kind: RowKind
    }

    private var allRows: [Row] {
        var rows: [Row] = []
        var id = 0
        func append(_ kind: RowKind) {
            rows.append(Row(id: id, kind: kind))
            id += 1
        }
        for file in files {
            append(.fileHeader(file))
            if file.isBinary {
                append(.binaryNote)
            }
            for hunk in file.hunks {
                append(.hunkHeader(hunk.header))
                for (index, line) in hunk.lines.enumerated() {
                    let selection: DiffLineSelection?
                    if line.kind != .noNewlineMarker,
                       let number = line.newNumber ?? line.oldNumber {
                        let start = max(0, index - 2)
                        let end = min(hunk.lines.count - 1, index + 2)
                        let snippet = hunk.lines[start...end]
                            .filter { $0.kind != .noNewlineMarker }
                            .map { snippetPrefix($0.kind) + " " + $0.text }
                            .joined(separator: "\n")
                        selection = DiffLineSelection(
                            filePath: file.newPath ?? file.oldPath ?? file.displayPath,
                            hunkHeader: hunk.header,
                            line: line,
                            lineNumber: number,
                            snippet: snippet
                        )
                    } else {
                        selection = nil
                    }
                    append(.line(line, selection: selection))
                }
            }
        }
        return rows
    }

    private func snippetPrefix(_ kind: DiffLine.Kind) -> String {
        switch kind {
        case .addition: "+"
        case .deletion: "-"
        case .context, .noNewlineMarker: " "
        }
    }

    /// Width (in characters) of one gutter column.
    private var gutterDigits: Int {
        var maxNumber = 1
        for file in files {
            for hunk in file.hunks {
                for line in hunk.lines {
                    if let old = line.oldNumber { maxNumber = max(maxNumber, old) }
                    if let new = line.newNumber { maxNumber = max(maxNumber, new) }
                }
            }
        }
        return max(2, String(maxNumber).count)
    }

    public var body: some View {
        let rows = allRows
        let limited = compact && !expanded && rows.count > compactLineLimit
        let visible = limited ? Array(rows.prefix(compactLineLimit)) : rows
        let digits = gutterDigits

        VStack(alignment: .leading, spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(visible) { row in
                        rowView(row, gutterDigits: digits)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            if limited {
                Button {
                    expanded = true
                } label: {
                    Text("Show all \(rows.count) lines")
                        .font(typography.captionFont)
                        .foregroundStyle(theme.link)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
            }
        }
        .background(theme.codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private func rowView(_ row: Row, gutterDigits: Int) -> some View {
        switch row.kind {
        case .fileHeader(let file):
            HStack(spacing: 8) {
                Text(file.displayPath)
                    .font(typography.captionMonoFont)
                    .foregroundStyle(theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if file.kind == .renamed {
                    badge("renamed", color: theme.warning)
                }
                if file.isBinary {
                    badge("binary", color: theme.textHint)
                } else {
                    badge("+\(file.additions)", color: theme.success)
                    badge("−\(file.deletions)", color: theme.danger)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.codeHeaderBackground)
        case .hunkHeader(let header):
            Text(header)
                .font(typography.codeFont)
                .foregroundStyle(theme.textSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 3)
                .background(theme.hunkHeaderBackground)
        case .binaryNote:
            Text("Binary file not shown")
                .font(typography.captionFont)
                .foregroundStyle(theme.textHint)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
        case .line(let line, let selection):
            let hasComment: Bool = {
                guard let selection else { return false }
                return commentedLineKeys.contains(
                    Self.lineKey(lineNumber: selection.lineNumber, kind: line.kind)
                )
            }()
            if let onSelectLine, let selection {
                Button {
                    onSelectLine(selection)
                } label: {
                    lineRow(line, gutterDigits: gutterDigits, hasComment: hasComment)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                lineRow(line, gutterDigits: gutterDigits, hasComment: hasComment)
            }
        }
    }

    private func lineRow(_ line: DiffLine, gutterDigits: Int, hasComment: Bool) -> some View {
        let (background, foreground, prefix): (Color?, Color, String) = {
            switch line.kind {
            case .addition:
                return (theme.diffAddedBackground, theme.diffAddedForeground, "+")
            case .deletion:
                return (theme.diffRemovedBackground, theme.diffRemovedForeground, "-")
            case .context:
                return (nil, theme.textPrimary, " ")
            case .noNewlineMarker:
                return (nil, theme.textHint, " ")
            }
        }()

        var text = AttributedString(
            paddedNumber(line.oldNumber, width: gutterDigits)
                + " "
                + paddedNumber(line.newNumber, width: gutterDigits)
                + "  "
        )
        text.foregroundColor = hasComment ? theme.link : theme.textHint
        text.font = typography.captionMonoFont
        var content = AttributedString(prefix + " " + line.text)
        content.foregroundColor = foreground
        text.append(content)

        return HStack(spacing: 4) {
            if hasComment {
                Image(systemName: "text.bubble.fill")
                    .font(.caption2)
                    .foregroundStyle(theme.link)
            }
            Text(text)
                .font(typography.codeFont)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, typography.codeLineSpacing / 2)
        .background(hasComment ? theme.link.opacity(0.12) : (background ?? Color.clear))
    }

    private func paddedNumber(_ number: Int?, width: Int) -> String {
        let digits = number.map(String.init) ?? ""
        if digits.count >= width { return digits }
        return String(repeating: " ", count: width - digits.count) + digits
    }

    private func badge(_ label: String, color: Color) -> some View {
        Text(label)
            .font(typography.captionMonoFont)
            .foregroundStyle(color)
    }
}
