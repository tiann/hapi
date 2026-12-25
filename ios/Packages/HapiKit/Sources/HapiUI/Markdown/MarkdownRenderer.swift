import Foundation
import Markdown
import SwiftUI

// MARK: - hapiOpenURL environment

/// Link-open handler for everything the markdown renderer emits: regular
/// URLs (after `HrefPolicy` filtering) and `hapi-file://?path=&line=` file
/// references (decode with `FilePathLink(url:)`). The app decides what to do
/// (SFSafariViewController, session file viewer, confirm sheet for
/// `.confirmFirst` schemes); HapiUI never opens anything by itself.
public struct HapiOpenURLAction: Sendable {
    public typealias Handler = @Sendable (URL) -> Void

    private let handler: Handler

    public init(handler: @escaping Handler) {
        self.handler = handler
    }

    public func callAsFunction(_ url: URL) {
        handler(url)
    }
}

private struct HapiOpenURLKey: EnvironmentKey {
    static let defaultValue = HapiOpenURLAction { _ in }
}

public extension EnvironmentValues {
    /// Handler invoked for links tapped inside HapiUI markdown content.
    /// Defaults to a no-op; the app must install its own handler.
    var hapiOpenURL: HapiOpenURLAction {
        get { self[HapiOpenURLKey.self] }
        set { self[HapiOpenURLKey.self] = newValue }
    }
}

// MARK: - Block model

public struct MarkdownTableModel: Equatable, Sendable {
    public enum Alignment: Equatable, Sendable {
        case left
        case center
        case right
    }

    public var columnAlignments: [Alignment?]
    public var header: [AttributedString]
    public var rows: [[AttributedString]]

    public init(columnAlignments: [Alignment?], header: [AttributedString], rows: [[AttributedString]]) {
        self.columnAlignments = columnAlignments
        self.header = header
        self.rows = rows
    }

    /// Plain tab-separated representation for pasting into spreadsheets / notes.
    public func tsvText() -> String {
        let allRows = [header] + rows
        return allRows
            .map { row in
                row.map { cell in
                    String(cell.characters)
                        .replacingOccurrences(of: "\t", with: " ")
                        .replacingOccurrences(of: "\n", with: " ")
                }.joined(separator: "\t")
            }
            .joined(separator: "\n")
    }

    /// GFM Markdown table representation preserving column alignments.
    public func markdownText() -> String {
        let columnCount = max(header.count, columnAlignments.count, rows.map(\.count).max() ?? 0)
        guard columnCount > 0 else { return "" }

        func escapeCell(_ cell: AttributedString) -> String {
            String(cell.characters)
                .replacingOccurrences(of: "|", with: "\\|")
                .replacingOccurrences(of: "\n", with: "<br>")
        }

        func formatRow(_ cells: [AttributedString]) -> String {
            let padded = (0..<columnCount).map { idx in
                idx < cells.count ? escapeCell(cells[idx]) : ""
            }
            return "| " + padded.joined(separator: " | ") + " |"
        }

        let separator = "| " + (0..<columnCount).map { idx -> String in
            let alignment = idx < columnAlignments.count ? columnAlignments[idx] : nil
            switch alignment {
            case .left: return ":---"
            case .center: return ":---:"
            case .right: return "---:"
            case nil: return "---"
            }
        }.joined(separator: " | ") + " |"

        var lines = [formatRow(header), separator]
        lines.append(contentsOf: rows.map(formatRow))
        return lines.joined(separator: "\n")
    }
}

public struct MarkdownListModel: Equatable, Sendable {
    public struct Item: Equatable, Sendable {
        /// nil for plain list items; true/false for GFM task list items.
        public var checkbox: Bool?
        public var blocks: [MarkdownBlockNode]

        public init(checkbox: Bool? = nil, blocks: [MarkdownBlockNode]) {
            self.checkbox = checkbox
            self.blocks = blocks
        }
    }

    public var isOrdered: Bool
    public var startIndex: Int
    public var items: [Item]

    public init(isOrdered: Bool, startIndex: Int = 1, items: [Item]) {
        self.isOrdered = isOrdered
        self.startIndex = startIndex
        self.items = items
    }
}

/// GitHub Flavored Markdown admonition callout kinds (`> [!NOTE]`, etc.).
public enum MarkdownAdmonitionKind: String, CaseIterable, Equatable, Sendable {
    case note
    case tip
    case important
    case warning
    case caution

    public var title: String {
        switch self {
        case .note: "Note"
        case .tip: "Tip"
        case .important: "Important"
        case .warning: "Warning"
        case .caution: "Caution"
        }
    }

    public var symbolName: String {
        switch self {
        case .note: "info.circle"
        case .tip: "lightbulb"
        case .important: "exclamationmark.bubble"
        case .warning: "exclamationmark.triangle"
        case .caution: "flame"
        }
    }
}

/// Renderer-ready markdown block tree. Built from source text by
/// `MarkdownBlockTree.build(from:)`; pure data, so the conversion is unit
/// testable without rendering any view.
public indirect enum MarkdownBlockNode: Equatable, Sendable {
    case paragraph(AttributedString)
    case heading(level: Int, AttributedString)
    case codeBlock(language: String?, code: String)
    case blockquote([MarkdownBlockNode])
    case admonition(MarkdownAdmonitionKind, [MarkdownBlockNode])
    case list(MarkdownListModel)
    case table(MarkdownTableModel)
    case thematicBreak
    /// Markdown image reference. Chat images arrive via tool results, not
    /// markdown, so this renders as a placeholder link row.
    case image(alt: String, destination: String?)
}

// MARK: - Block tree builder

public enum MarkdownBlockTree {
    /// Pre-processes the raw source (table repair + indented-code disable,
    /// mirroring the web's remark plugin order), parses it with
    /// swift-markdown (GFM tables/strikethrough/task lists; smart-quote
    /// substitution disabled to match remark output), and folds the tree
    /// into renderer-ready blocks.
    public static func build(from markdown: String, workspacePath: String? = nil) -> [MarkdownBlockNode] {
        let prepared = MarkdownTransforms.disableIndentedCode(
            MarkdownTransforms.repairTables(markdown)
        )
        let document = Document(parsing: prepared, options: [.disableSmartOpts])
        var builder = BlockBuilder(workspacePath: workspacePath)
        return builder.visit(document)
    }
}

struct BlockBuilder: MarkupVisitor {
    typealias Result = [MarkdownBlockNode]

    var workspacePath: String? = nil

    mutating func defaultVisit(_ markup: Markup) -> [MarkdownBlockNode] {
        // Unknown containers (custom blocks, directives): flatten children.
        markup.children.flatMap { visit($0) }
    }

    mutating func visitDocument(_ document: Markdown.Document) -> [MarkdownBlockNode] {
        document.children.flatMap { visit($0) }
    }

    mutating func visitParagraph(_ paragraph: Paragraph) -> [MarkdownBlockNode] {
        let children = Array(paragraph.children)
        if children.count == 1, let image = children[0] as? Markdown.Image {
            var inline = InlineBuilder(insideLink: true, workspacePath: workspacePath)
            let alt = String(inline.content(of: image).characters)
            return [.image(alt: alt, destination: image.source)]
        }
        var inline = InlineBuilder(workspacePath: workspacePath)
        return [.paragraph(inline.content(of: paragraph))]
    }

    mutating func visitHeading(_ heading: Heading) -> [MarkdownBlockNode] {
        var inline = InlineBuilder(workspacePath: workspacePath)
        let level = min(max(heading.level, 1), 6)
        return [.heading(level: level, inline.content(of: heading))]
    }

    mutating func visitCodeBlock(_ codeBlock: CodeBlock) -> [MarkdownBlockNode] {
        var code = codeBlock.code
        if code.hasSuffix("\n") {
            code = String(code.dropLast())
        }
        // The fence info string may carry extra tokens ("swift lineNumbers");
        // only the first token is the language.
        var language: String? = nil
        if let info = codeBlock.language {
            let token = info.split(separator: " ").first.map(String.init) ?? info
            language = token.isEmpty ? nil : token
        }
        return [.codeBlock(language: language, code: code)]
    }

    mutating func visitHTMLBlock(_ html: HTMLBlock) -> [MarkdownBlockNode] {
        // The web drops raw HTML (react-markdown default). Showing the
        // literal source is the conservative visible choice on iOS.
        var raw = html.rawHTML
        if raw.hasSuffix("\n") {
            raw = String(raw.dropLast())
        }
        return [.paragraph(AttributedString(raw))]
    }

    mutating func visitBlockQuote(_ blockQuote: BlockQuote) -> [MarkdownBlockNode] {
        var children = blockQuote.children.flatMap { visit($0) }
        if let (kind, remaining) = Self.extractAdmonition(from: children) {
            children = remaining
            return [.admonition(kind, children)]
        }
        return [.blockquote(children)]
    }

    private static let admonitionPrefixRegex = try! NSRegularExpression(
        pattern: #"^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t\n]+|$)"#,
        options: [.caseInsensitive]
    )

    private static func extractAdmonition(
        from children: [MarkdownBlockNode]
    ) -> (MarkdownAdmonitionKind, [MarkdownBlockNode])? {
        guard case .paragraph(let first) = children.first else { return nil }
        let plain = String(first.characters)
        let nsRange = NSRange(plain.startIndex..<plain.endIndex, in: plain)
        guard let match = admonitionPrefixRegex.firstMatch(in: plain, range: nsRange),
              let tagRange = Range(match.range(at: 1), in: plain),
              let fullRange = Range(match.range(at: 0), in: plain),
              let kind = MarkdownAdmonitionKind(rawValue: plain[tagRange].lowercased()) else {
            return nil
        }

        var updated = Array(children.dropFirst())
        if fullRange.upperBound < plain.endIndex {
            let offset = plain.distance(from: plain.startIndex, to: fullRange.upperBound)
            let attrStart = first.characters.index(first.startIndex, offsetBy: offset)
            let remainder = AttributedString(first[attrStart..<first.endIndex])
            if !String(remainder.characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                updated.insert(.paragraph(remainder), at: 0)
            }
        }
        return (kind, updated)
    }

    mutating func visitUnorderedList(_ unorderedList: UnorderedList) -> [MarkdownBlockNode] {
        [.list(makeList(from: unorderedList, ordered: false, start: 1))]
    }

    mutating func visitOrderedList(_ orderedList: OrderedList) -> [MarkdownBlockNode] {
        [.list(makeList(from: orderedList, ordered: true, start: Int(clamping: orderedList.startIndex)))]
    }

    mutating func visitThematicBreak(_ thematicBreak: ThematicBreak) -> [MarkdownBlockNode] {
        [.thematicBreak]
    }

    mutating func visitTable(_ table: Markdown.Table) -> [MarkdownBlockNode] {
        let columnCount = max(table.maxColumnCount, 1)
        var inline = InlineBuilder(workspacePath: workspacePath)

        var header: [AttributedString] = []
        for cell in table.head.cells {
            header.append(inline.content(of: cell))
        }
        while header.count < columnCount {
            header.append(AttributedString())
        }

        var rows: [[AttributedString]] = []
        for row in table.body.rows {
            var cells: [AttributedString] = []
            for cell in row.cells {
                cells.append(inline.content(of: cell))
            }
            while cells.count < columnCount {
                cells.append(AttributedString())
            }
            rows.append(cells)
        }

        var alignments: [MarkdownTableModel.Alignment?] = table.columnAlignments.map { alignment -> MarkdownTableModel.Alignment? in
            switch alignment {
            case .left: return .left
            case .center: return .center
            case .right: return .right
            case nil: return nil
            }
        }
        while alignments.count < columnCount {
            alignments.append(nil)
        }

        return [.table(MarkdownTableModel(
            columnAlignments: alignments,
            header: header,
            rows: rows
        ))]
    }

    private mutating func makeList(
        from container: some ListItemContainer,
        ordered: Bool,
        start: Int
    ) -> MarkdownListModel {
        var items: [MarkdownListModel.Item] = []
        for item in container.listItems {
            let checkbox: Bool? = item.checkbox.map { $0 == .checked }
            let blocks = item.children.flatMap { visit($0) }
            items.append(MarkdownListModel.Item(checkbox: checkbox, blocks: blocks))
        }
        return MarkdownListModel(isOrdered: ordered, startIndex: start, items: items)
    }
}

// MARK: - Inline builder

/// Folds inline markup into an `AttributedString`:
/// - bold / italic / strikethrough / inline code via
///   `InlinePresentationIntent` (theme styling is applied at render time),
/// - links via the `.link` attribute after `HrefPolicy` filtering (blocked
///   schemes render as plain text; scheme-less hrefs only survive as
///   workspace file links — anything else is inert, matching the web's
///   fail-closed rule),
/// - bare `scheme://` URLs and workspace file paths in plain text are
///   auto-linked (`MarkdownTransforms.detectAutolinkRanges` /
///   `detectFilePathRanges`); file references use `hapi-file://` URLs.
struct InlineBuilder: MarkupVisitor {
    typealias Result = AttributedString

    /// Inside a link (or alt text) no nested autolinking happens — mirrors
    /// the web plugin skipping `link` parents.
    var insideLink: Bool
    var workspacePath: String?

    init(insideLink: Bool = false, workspacePath: String? = nil) {
        self.insideLink = insideLink
        self.workspacePath = workspacePath
    }

    /// Concatenated visit of all children.
    mutating func content(of markup: Markup) -> AttributedString {
        var output = AttributedString()
        for child in markup.children {
            output += visit(child)
        }
        return output
    }

    mutating func defaultVisit(_ markup: Markup) -> AttributedString {
        content(of: markup)
    }

    mutating func visitText(_ text: Markdown.Text) -> AttributedString {
        insideLink ? AttributedString(text.string) : Self.linkified(text.string, workspacePath: workspacePath)
    }

    mutating func visitSoftBreak(_ softBreak: SoftBreak) -> AttributedString {
        AttributedString(" ")
    }

    mutating func visitLineBreak(_ lineBreak: LineBreak) -> AttributedString {
        AttributedString("\n")
    }

    mutating func visitInlineHTML(_ inlineHTML: InlineHTML) -> AttributedString {
        AttributedString(inlineHTML.rawHTML)
    }

    mutating func visitSymbolLink(_ symbolLink: SymbolLink) -> AttributedString {
        var piece = AttributedString(symbolLink.destination ?? "")
        piece.inlinePresentationIntent = .code
        return piece
    }

    mutating func visitEmphasis(_ emphasis: Emphasis) -> AttributedString {
        Self.addingIntent(.emphasized, to: content(of: emphasis))
    }

    mutating func visitStrong(_ strong: Strong) -> AttributedString {
        Self.addingIntent(.stronglyEmphasized, to: content(of: strong))
    }

    mutating func visitStrikethrough(_ strikethrough: Strikethrough) -> AttributedString {
        Self.addingIntent(.strikethrough, to: content(of: strikethrough))
    }

    mutating func visitInlineCode(_ inlineCode: InlineCode) -> AttributedString {
        var piece = AttributedString(inlineCode.code)
        piece.inlinePresentationIntent = .code
        if !insideLink,
           let fileLink = MarkdownTransforms.filePathLink(forInlineCode: inlineCode.code),
           let url = fileLink.url {
            piece.link = url
        }
        return piece
    }

    mutating func visitLink(_ link: Markdown.Link) -> AttributedString {
        let wasInsideLink = insideLink
        insideLink = true
        var label = content(of: link)
        insideLink = wasInsideLink

        var target = link.destination ?? ""
        var trailing: AttributedString? = nil

        // Angle autolinks (`<https://x，>`) have text == destination; strip
        // trailing CJK punctuation out of the link (remark-strip-cjk-autolink
        // parity — explicit `[text](url)` links are never modified).
        let plain = String(label.characters)
        if !target.isEmpty, plain == target,
           let split = MarkdownTransforms.splitTrailingCJKPunctuation(fromAutolink: target) {
            target = split.url
            label = AttributedString(split.url)
            trailing = AttributedString(split.trailing)
        }

        var result = label
        if target.isEmpty {
            // No destination — plain text.
        } else if let fileLink = MarkdownTransforms.fileLinkTarget(forExplicitHref: target, workspacePath: workspacePath),
                  let url = fileLink.url {
            result.link = url
        } else if !HrefPolicy.hasScheme(target) {
            // Scheme-less: session citations (`/sessions/<id>`) become in-app
            // links; everything else path-like renders inert (web #1452 rule).
            // Repo-relative and local file URLs are resolved by fileLinkTarget above.
            if let sessionLink = MarkdownTransforms.sessionLinkTarget(forExplicitHref: target),
               let url = sessionLink.url {
                result.link = url
            }
        } else {
            let scheme = HrefPolicy.normalizedScheme(of: target)
            if scheme == SessionPathLink.urlScheme || scheme == FilePathLink.urlScheme {
                // Internal link schemes are emitted by our own transforms only.
            } else {
                switch HrefPolicy.classify(target) {
                case .blocked:
                    break
                case .allowed, .confirmFirst:
                    if let url = Self.makeURL(from: target) {
                        result.link = url
                    }
                }
            }
        }

        if let trailing {
            result += trailing
        }
        return result
    }

    mutating func visitImage(_ image: Markdown.Image) -> AttributedString {
        let wasInsideLink = insideLink
        insideLink = true
        let altText = content(of: image)
        insideLink = wasInsideLink

        let alt = String(altText.characters)
        let label = alt.isEmpty ? (image.source ?? "image") : alt
        var piece = AttributedString(label)
        if let source = image.source,
           HrefPolicy.hasScheme(source),
           HrefPolicy.classify(source) != .blocked,
           let url = Self.makeURL(from: source) {
            piece.link = url
        }
        return piece
    }

    // MARK: helpers

    static func addingIntent(
        _ intent: InlinePresentationIntent,
        to attributed: AttributedString
    ) -> AttributedString {
        // Rebuild run-by-run instead of mutating in place: attribute writes
        // count as mutations and would invalidate the run iterator.
        var output = AttributedString()
        for run in attributed.runs {
            var piece = AttributedString(attributed[run.range])
            let existing = run.inlinePresentationIntent ?? []
            piece.inlinePresentationIntent = existing.union(intent)
            output.append(piece)
        }
        return output
    }

    static func linkified(_ string: String, workspacePath: String? = nil) -> AttributedString {
        var output = AttributedString()
        var cursor = string.startIndex
        for hit in MarkdownTransforms.detectAutolinkRanges(in: string) {
            if hit.range.lowerBound > cursor {
                output += sessionAndFilePathLinked(String(string[cursor..<hit.range.lowerBound]))
            }
            var piece = AttributedString(hit.url)
            let scheme = HrefPolicy.normalizedScheme(of: hit.url)
            if let fileLink = MarkdownTransforms.fileLinkTarget(forExplicitHref: hit.url, workspacePath: workspacePath),
               let url = fileLink.url {
                piece.link = url
            } else if scheme != SessionPathLink.urlScheme,
               scheme != FilePathLink.urlScheme,
               HrefPolicy.classify(hit.url) != .blocked,
               let url = makeURL(from: hit.url) {
                piece.link = url
            }
            output += piece
            cursor = hit.range.upperBound
        }
        if cursor < string.endIndex {
            output += sessionAndFilePathLinked(String(string[cursor...]))
        }
        return output
    }

    static func sessionAndFilePathLinked(_ string: String) -> AttributedString {
        let hits = MarkdownTransforms.detectSessionPathRanges(in: string)
        guard !hits.isEmpty else { return filePathLinked(string) }
        var output = AttributedString()
        var cursor = string.startIndex
        for (range, link) in hits {
            if range.lowerBound > cursor {
                output += filePathLinked(String(string[cursor..<range.lowerBound]))
            }
            var piece = AttributedString(String(string[range]))
            if let url = link.url {
                piece.link = url
            }
            output += piece
            cursor = range.upperBound
        }
        if cursor < string.endIndex {
            output += filePathLinked(String(string[cursor...]))
        }
        return output
    }

    static func filePathLinked(_ string: String) -> AttributedString {
        let hits = MarkdownTransforms.detectFilePathRanges(in: string)
        guard !hits.isEmpty else { return AttributedString(string) }
        var output = AttributedString()
        var cursor = string.startIndex
        for (range, link) in hits {
            if range.lowerBound > cursor {
                output += AttributedString(String(string[cursor..<range.lowerBound]))
            }
            var piece = AttributedString(String(string[range]))
            if let url = link.url {
                piece.link = url
            }
            output += piece
            cursor = range.upperBound
        }
        if cursor < string.endIndex {
            output += AttributedString(String(string[cursor...]))
        }
        return output
    }

    static func makeURL(from string: String) -> URL? {
        if let url = URL(string: string) { return url }
        guard let encoded = string.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else {
            return nil
        }
        return URL(string: encoded)
    }
}

// MARK: - Theme application

/// Applies palette-dependent styling to a built inline string: inline-code
/// runs get the monospaced font + chip colors, link runs get the link color
/// and underline. Bold/italic/strikethrough render natively from
/// `InlinePresentationIntent`.
func hapiStyledText(_ source: AttributedString, theme: HapiTheme, typography: HapiTypography) -> AttributedString {
    var needsStyling = false
    for run in source.runs {
        if run.link != nil || (run.inlinePresentationIntent?.contains(.code) == true) {
            needsStyling = true
            break
        }
    }
    guard needsStyling else { return source }
    var output = AttributedString()
    for run in source.runs {
        var piece = AttributedString(source[run.range])
        if let intent = run.inlinePresentationIntent, intent.contains(.code) {
            piece[AttributeScopes.SwiftUIAttributes.FontAttribute.self] = typography.inlineCodeFont
            piece[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] = theme.inlineCodeForeground
            piece[AttributeScopes.SwiftUIAttributes.BackgroundColorAttribute.self] = theme.inlineCodeBackground
        }
        if run.link != nil {
            piece[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] = theme.link
            piece[AttributeScopes.SwiftUIAttributes.UnderlineStyleAttribute.self] = .single
        }
        output.append(piece)
    }
    return output
}

// MARK: - Views

/// SwiftUI markdown renderer. Parses in `init` (cheap enough for chat-sized
/// content; streaming updates re-parse on each source change) and renders the
/// block tree. Link taps — including `hapi-file://` workspace references —
/// are delivered to `\.hapiOpenURL`.
public struct MarkdownView: View {
    private let segments: [MarkdownSegment]
    private let deferTrailingCodeHighlight: Bool
    @Environment(\.hapiOpenURL) private var hapiOpenURL

    public init(markdown: String, deferTrailingCodeHighlight: Bool = false) {
        self.segments = MarkdownSegment.segments(of: MarkdownBlockTree.build(from: markdown))
        self.deferTrailingCodeHighlight = deferTrailingCodeHighlight
    }

    public init(blocks: [MarkdownBlockNode], deferTrailingCodeHighlight: Bool = false) {
        self.segments = MarkdownSegment.segments(of: blocks)
        self.deferTrailingCodeHighlight = deferTrailingCodeHighlight
    }

    init(segments: [MarkdownSegment], deferTrailingCodeHighlight: Bool = false) {
        self.segments = segments
        self.deferTrailingCodeHighlight = deferTrailingCodeHighlight
    }

    public var body: some View {
        let open = hapiOpenURL
        MarkdownBlockListView(segments: segments, deferTrailingCodeHighlight: deferTrailingCodeHighlight)
            .environment(\.openURL, OpenURLAction { url in
                // Route AttributedString link taps into the app handler.
                open(url)
                return .handled
            })
    }
}

struct MarkdownBlockListView: View {
    let segments: [MarkdownSegment]
    var deferTrailingCodeHighlight: Bool = false

    init(blocks: [MarkdownBlockNode], deferTrailingCodeHighlight: Bool = false) {
        self.segments = MarkdownSegment.segments(of: blocks)
        self.deferTrailingCodeHighlight = deferTrailingCodeHighlight
    }

    init(segments: [MarkdownSegment], deferTrailingCodeHighlight: Bool = false) {
        self.segments = segments
        self.deferTrailingCodeHighlight = deferTrailingCodeHighlight
    }

    var body: some View {
        // Consecutive prose shares one selectable text view so a selection
        // can cross paragraphs; other blocks keep their own views.
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(segments.enumerated()), id: \.offset) { index, segment in
                let isLastSegment = index == segments.count - 1
                segmentView(segment, isLastSegment: isLastSegment)
                    .padding(.top, index > 0 ? Self.spacing(before: segment.first ?? .thematicBreak,
                                                            after: segments[index - 1].last) : 0)
            }
        }
    }

    @ViewBuilder
    private func segmentView(_ segment: MarkdownSegment, isLastSegment: Bool) -> some View {
        switch segment {
        case .text(let prose):
            #if canImport(UIKit)
            SelectableProseView(blocks: prose)
            #else
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(prose.enumerated()), id: \.offset) { index, block in
                    MarkdownBlockView(block: block)
                        .padding(.top, Self.spacing(before: block, after: index > 0 ? prose[index - 1] : nil))
                }
            }
            #endif
        case .block(let block):
            MarkdownBlockView(
                block: block,
                deferCodeHighlighting: deferTrailingCodeHighlight && isLastSegment
            )
        }
    }

    // Pure layout calculation; does not need View's inferred MainActor isolation.
    nonisolated static func spacing(before block: MarkdownBlockNode, after previous: MarkdownBlockNode?) -> CGFloat {
        guard let previous else { return 0 }
        if case .heading = block { return 24 }
        if case .heading = previous { return 8 }
        return 12
    }
}

struct MarkdownBlockView: View {
    let block: MarkdownBlockNode
    var deferCodeHighlighting: Bool = false
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography

    var body: some View {
        switch block {
        case .paragraph(let text):
            SwiftUI.Text(hapiStyledText(text, theme: theme, typography: typography))
                .font(typography.bodyFont)
                .lineSpacing(typography.bodyLineSpacing)
                .fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(theme.textPrimary)
                .textSelection(.enabled)
        case .heading(let level, let text):
            SwiftUI.Text(hapiStyledText(text, theme: theme, typography: typography))
                .font(typography.headingFont(level))
                .fixedSize(horizontal: false, vertical: true)
                .foregroundStyle(theme.textPrimary)
                .textSelection(.enabled)
        case .codeBlock(let language, let code):
            CodeBlockView(language: language, code: code, deferHighlighting: deferCodeHighlighting)
        case .blockquote(let children):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5)
                    .fill(theme.quoteBar)
                    .frame(width: 3)
                MarkdownBlockListView(blocks: children)
                    .frame(maxWidth: .infinity, alignment: .leading)
                MarkdownQuoteCopyButton(blocks: children)
                    .padding(.top, -6)
                    .padding(.trailing, -6)
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(10)
            .background(theme.quoteBackground)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        case .admonition(let kind, let children):
            MarkdownAdmonitionView(kind: kind, children: children)
        case .list(let model):
            MarkdownListView(model: model)
        case .table(let model):
            MarkdownTableView(model: model)
        case .thematicBreak:
            Rectangle()
                .fill(theme.divider)
                .frame(height: 1)
                .padding(.vertical, 4)
        case .image(let alt, let destination):
            MarkdownImageRow(alt: alt, destination: destination)
        }
    }
}

/// Styled GitHub Flavored Markdown admonition callout (`[!NOTE]`, `[!TIP]`,
/// `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`).
struct MarkdownAdmonitionView: View {
    let kind: MarkdownAdmonitionKind
    let children: [MarkdownBlockNode]
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography

    private var accentColor: Color {
        switch kind {
        case .note: theme.link
        case .tip: theme.success
        case .important: Color.purple
        case .warning: theme.warning
        case .caution: theme.danger
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(accentColor)
                .frame(width: 3)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    SwiftUI.Image(systemName: kind.symbolName)
                        .font(.system(size: typography.captionSize, weight: .semibold))
                        .foregroundStyle(accentColor)
                    SwiftUI.Text(kind.title)
                        .font(typography.captionFont.weight(.semibold))
                        .foregroundStyle(accentColor)
                    Spacer(minLength: 4)
                    MarkdownQuoteCopyButton(blocks: children)
                        .padding(.vertical, -8)
                        .padding(.trailing, -6)
                }
                if !children.isEmpty {
                    MarkdownBlockListView(blocks: children)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(10)
        .background(accentColor.opacity(theme.isDark ? 0.14 : 0.08))
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}

/// One-tap copy for a blockquote's plain text (same feedback as code blocks).
/// Plain-text extraction runs lazily on tap instead of during scrolling body passes.
struct MarkdownQuoteCopyButton: View {
    let blocks: [MarkdownBlockNode]
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiPasteboard) private var pasteboard
    @State private var copiedBlocks: [MarkdownBlockNode]?

    private var showCopied: Bool { copiedBlocks == blocks }

    var body: some View {
        Button {
            let pasteboard = pasteboard
            let targetBlocks = blocks
            let text = MarkdownPlainText.text(of: targetBlocks)
            Task { @MainActor in
                pasteboard.copy(text)
                copiedBlocks = targetBlocks
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if copiedBlocks == targetBlocks {
                    copiedBlocks = nil
                }
            }
        } label: {
            SwiftUI.Image(systemName: showCopied ? "checkmark" : "doc.on.doc")
                .font(typography.captionFont)
                .foregroundStyle(showCopied ? theme.success : theme.textSecondary)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(SwiftUI.Text(showCopied ? "Copied" : "Copy quote"))
    }
}

struct MarkdownListView: View {
    let model: MarkdownListModel
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(model.items.enumerated()), id: \.offset) { index, item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    marker(for: item, index: index)
                    MarkdownBlockListView(blocks: item.blocks)
                }
            }
        }
    }

    @ViewBuilder
    private func marker(for item: MarkdownListModel.Item, index: Int) -> some View {
        if let checked = item.checkbox {
            SwiftUI.Image(systemName: checked ? "checkmark.square.fill" : "square")
                .font(.system(size: typography.bodySize - 2))
                .foregroundStyle(checked ? theme.accent : theme.textHint)
                .accessibilityLabel(SwiftUI.Text(checked ? "Completed" : "Not completed"))
        } else if model.isOrdered {
            SwiftUI.Text("\(model.startIndex + index).")
                .font(typography.bodyFont.monospacedDigit())
                .foregroundStyle(theme.textHint)
        } else {
            SwiftUI.Text("•")
                .font(typography.bodyFont)
                .foregroundStyle(theme.textHint)
        }
    }
}

struct MarkdownTableView: View {
    let model: MarkdownTableModel
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiPasteboard) private var pasteboard
    @Environment(\.displayScale) private var displayScale

    static let minimumColumnWidth: CGFloat = 60
    static let maximumColumnWidth: CGFloat = 300
    static let horizontalCellPadding: CGFloat = 10
    static let verticalCellPadding: CGFloat = 6

    private var columnCount: Int {
        max(model.header.count, model.rows.map(\.count).max() ?? 0)
    }

    private var rowCount: Int {
        1 + model.rows.count
    }

    private var dividerHeight: CGFloat {
        1 / max(1, displayScale)
    }

    var body: some View {
        tableContent
            .background(theme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(theme.divider, lineWidth: 1)
            )
            .contextMenu {
                Button {
                    let pasteboard = pasteboard
                    let markdown = model.markdownText()
                    Task { @MainActor in pasteboard.copy(markdown) }
                } label: {
                    Label("Copy as Markdown", systemImage: "doc.on.doc")
                }
                Button {
                    let pasteboard = pasteboard
                    let tsv = model.tsvText()
                    Task { @MainActor in pasteboard.copy(tsv) }
                } label: {
                    Label("Copy as Plain Text", systemImage: "tablecells")
                }
            }
    }

    @ViewBuilder
    private var tableContent: some View {
        #if canImport(UIKit)
        NativeMarkdownTableView(
            model: model,
            theme: theme,
            typography: typography,
            displayScale: displayScale
        )
        #else
        let cols = columnCount
        let rows = rowCount
        let alignments = (0..<cols).map(columnAlignment)
        ScrollView(.horizontal, showsIndicators: false) {
            MarkdownTableGridLayout(
                columns: cols,
                rowCount: rows,
                alignments: alignments,
                minColumnWidth: Self.minimumColumnWidth,
                maxColumnWidth: Self.maximumColumnWidth,
                horizontalPadding: Self.horizontalCellPadding,
                verticalPadding: Self.verticalCellPadding,
                dividerHeight: dividerHeight
            ) {
                // 1. Row backgrounds (header + body rows)
                theme.tableHeaderBackground
                ForEach(0..<model.rows.count, id: \.self) { rowIndex in
                    rowIndex.isMultiple(of: 2) ? Color.clear : theme.quoteBackground.opacity(0.6)
                }
                // 2. Horizontal hairline dividers between rows
                ForEach(0..<max(0, rows - 1), id: \.self) { _ in
                    theme.divider
                }
                // 3. Row-major cell texts (header row, then body rows)
                ForEach(0..<cols, id: \.self) { col in
                    let cell = col < model.header.count ? model.header[col] : AttributedString()
                    cellText(cell, column: col, header: true)
                }
                ForEach(0..<model.rows.count, id: \.self) { rowIndex in
                    let row = model.rows[rowIndex]
                    ForEach(0..<cols, id: \.self) { col in
                        let cell = col < row.count ? row[col] : AttributedString()
                        cellText(cell, column: col, header: false)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        #endif
    }

    private func cellText(_ cell: AttributedString, column: Int, header: Bool) -> some View {
        SwiftUI.Text(hapiStyledText(cell, theme: theme, typography: typography))
            .fontWeight(header ? .semibold : nil)
            .font(typography.bodyFont)
            .foregroundStyle(theme.textPrimary)
            .multilineTextAlignment(textAlignment(column))
    }

    private func columnAlignment(_ index: Int) -> HorizontalAlignment {
        guard index < model.columnAlignments.count, let alignment = model.columnAlignments[index] else {
            return .leading
        }
        switch alignment {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }

    private func textAlignment(_ index: Int) -> TextAlignment {
        guard index < model.columnAlignments.count, let alignment = model.columnAlignments[index] else {
            return .leading
        }
        switch alignment {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }
}

/// Single-pass cached table layout replacing SwiftUI `Grid` + per-cell custom
/// `Layout` wrappers. Measures column widths clamped to `minColumnWidth...maxColumnWidth`,
/// wraps every cell at its column width to compute exact row heights, and caches
/// the measurements across repeated `sizeThatFits` probes.
struct MarkdownTableGridLayout: Layout {
    let columns: Int
    let rowCount: Int
    let alignments: [HorizontalAlignment]
    let minColumnWidth: CGFloat
    let maxColumnWidth: CGFloat
    let horizontalPadding: CGFloat
    let verticalPadding: CGFloat
    let dividerHeight: CGFloat

    struct Cache {
        var textColumnWidths: [CGFloat] = []
        var rowHeights: [CGFloat] = []
        var totalSize: CGSize = .zero
        var valid = false
    }

    func makeCache(subviews: Subviews) -> Cache {
        Cache()
    }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache.valid = false
    }

    private func compute(subviews: Subviews, cache: inout Cache) {
        guard !cache.valid else { return }
        guard columns > 0, rowCount > 0 else {
            cache.textColumnWidths = []
            cache.rowHeights = []
            cache.totalSize = .zero
            cache.valid = true
            return
        }
        let dividerCount = max(0, rowCount - 1)
        let cellStart = rowCount + dividerCount
        guard subviews.count >= cellStart + rowCount * columns else {
            cache.textColumnWidths = []
            cache.rowHeights = []
            cache.totalSize = .zero
            cache.valid = true
            return
        }

        var colWidths = Array(repeating: minColumnWidth, count: columns)
        for row in 0..<rowCount {
            let rowBase = cellStart + row * columns
            for col in 0..<columns {
                let natural = subviews[rowBase + col].sizeThatFits(.unspecified).width
                let clamped = min(max(ceil(natural), minColumnWidth), maxColumnWidth)
                if clamped > colWidths[col] {
                    colWidths[col] = clamped
                }
            }
        }

        var rowHeights = Array(repeating: CGFloat(0), count: rowCount)
        var totalHeight: CGFloat = 0
        for row in 0..<rowCount {
            let rowBase = cellStart + row * columns
            var maxCellHeight: CGFloat = 0
            for col in 0..<columns {
                let height = subviews[rowBase + col].sizeThatFits(
                    ProposedViewSize(width: colWidths[col], height: nil)
                ).height
                if height > maxCellHeight {
                    maxCellHeight = height
                }
            }
            let totalRowHeight = ceil(maxCellHeight) + 2 * verticalPadding
            rowHeights[row] = totalRowHeight
            totalHeight += totalRowHeight
        }
        totalHeight += CGFloat(dividerCount) * dividerHeight

        let totalWidth = colWidths.reduce(0) { $0 + $1 + 2 * horizontalPadding }
        cache.textColumnWidths = colWidths
        cache.rowHeights = rowHeights
        cache.totalSize = CGSize(width: totalWidth, height: totalHeight)
        cache.valid = true
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        compute(subviews: subviews, cache: &cache)
        return cache.totalSize
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        compute(subviews: subviews, cache: &cache)
        guard columns > 0, rowCount > 0, !cache.textColumnWidths.isEmpty else { return }
        let dividerCount = max(0, rowCount - 1)
        let cellStart = rowCount + dividerCount
        let totalWidth = max(bounds.width, cache.totalSize.width)

        var y = bounds.minY
        for row in 0..<rowCount {
            let rowHeight = cache.rowHeights[row]
            // Row background
            subviews[row].place(
                at: CGPoint(x: bounds.minX, y: y),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: totalWidth, height: rowHeight)
            )
            // Row cells
            let rowBase = cellStart + row * columns
            var x = bounds.minX
            for col in 0..<columns {
                let textWidth = cache.textColumnWidths[col]
                let cellWidth = textWidth + 2 * horizontalPadding
                let alignment = col < alignments.count ? alignments[col] : .leading
                let anchor: UnitPoint
                let placeX: CGFloat
                switch alignment {
                case .center:
                    anchor = .top
                    placeX = x + horizontalPadding + textWidth / 2
                case .trailing:
                    anchor = .topTrailing
                    placeX = x + horizontalPadding + textWidth
                default:
                    anchor = .topLeading
                    placeX = x + horizontalPadding
                }
                subviews[rowBase + col].place(
                    at: CGPoint(x: placeX, y: y + verticalPadding),
                    anchor: anchor,
                    proposal: ProposedViewSize(width: textWidth, height: nil)
                )
                x += cellWidth
            }
            y += rowHeight
            // Divider after every row except the last
            if row < dividerCount {
                subviews[rowCount + row].place(
                    at: CGPoint(x: bounds.minX, y: y),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: totalWidth, height: dividerHeight)
                )
                y += dividerHeight
            }
        }
    }
}

struct MarkdownImageRow: View {
    let alt: String
    let destination: String?
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiOpenURL) private var hapiOpenURL

    var body: some View {
        let label = alt.isEmpty ? (destination ?? "image") : alt
        let url: URL? = destination.flatMap { dest in
            guard HrefPolicy.hasScheme(dest), HrefPolicy.classify(dest) != .blocked else { return nil }
            return InlineBuilder.makeURL(from: dest)
        }

        HStack(spacing: 6) {
            SwiftUI.Image(systemName: "photo")
                .font(.system(size: typography.captionSize))
                .foregroundStyle(theme.textHint)
            if let url {
                Button {
                    hapiOpenURL(url)
                } label: {
                    SwiftUI.Text(label)
                        .font(typography.captionFont)
                        .foregroundStyle(theme.link)
                        .underline()
                        .lineLimit(1)
                }
                .buttonStyle(.plain)
            } else {
                SwiftUI.Text(label)
                    .font(typography.captionFont)
                    .foregroundStyle(theme.textSecondary)
                    .lineLimit(1)
            }
        }
        .padding(8)
        .background(theme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
