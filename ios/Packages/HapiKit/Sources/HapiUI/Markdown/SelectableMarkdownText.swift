import SwiftUI
#if canImport(UIKit)
import UIKit
import UniformTypeIdentifiers
#endif

// MARK: - Segmenting

/// A rendered stretch of a block list: consecutive prose blocks (paragraphs,
/// headings, prose-only lists) are merged into one selectable text view so a
/// selection can span paragraphs; everything else keeps its own view.
enum MarkdownSegment: Equatable {
    case text([MarkdownBlockNode])
    case block(MarkdownBlockNode)

    var first: MarkdownBlockNode? {
        switch self {
        case .text(let blocks): blocks.first
        case .block(let block): block
        }
    }

    var last: MarkdownBlockNode? {
        switch self {
        case .text(let blocks): blocks.last
        case .block(let block): block
        }
    }

    static func segments(of blocks: [MarkdownBlockNode]) -> [MarkdownSegment] {
        var output: [MarkdownSegment] = []
        var run: [MarkdownBlockNode] = []
        for block in blocks {
            if isProse(block) {
                run.append(block)
            } else {
                if !run.isEmpty { output.append(.text(run)); run = [] }
                output.append(.block(block))
            }
        }
        if !run.isEmpty { output.append(.text(run)) }
        return output
    }

    /// Blocks the attributed-string builder can lay out faithfully.
    static func isProse(_ block: MarkdownBlockNode) -> Bool {
        switch block {
        case .paragraph, .heading: true
        case .list(let model): model.items.allSatisfy { $0.blocks.allSatisfy(isProse) }
        default: false
        }
    }
}

// MARK: - Plain text

/// Plain-text rendering of a block tree, used by copy actions.
public enum MarkdownPlainText {
    public static func text(of blocks: [MarkdownBlockNode]) -> String {
        blocks.map(text(of:)).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    static func text(of block: MarkdownBlockNode) -> String {
        switch block {
        case .paragraph(let text), .heading(_, let text):
            return String(text.characters)
        case .codeBlock(_, let code):
            return code
        case .blockquote(let children):
            return text(of: children)
        case .admonition(let kind, let children):
            let body = text(of: children)
            return body.isEmpty ? kind.title : "\(kind.title): \(body)"
        case .list(let model):
            return model.items.enumerated().map { index, item in
                let marker = listMarker(model: model, item: item, index: index)
                let body = text(of: item.blocks)
                    .split(separator: "\n", omittingEmptySubsequences: false)
                    .enumerated()
                    .map { $0.offset == 0 ? String($0.element) : "  " + $0.element }
                    .joined(separator: "\n")
                return "\(marker) \(body)"
            }.joined(separator: "\n")
        case .table(let model):
            let rows = [model.header] + model.rows
            return rows.map { $0.map { String($0.characters) }.joined(separator: "\t") }.joined(separator: "\n")
        case .thematicBreak:
            return "---"
        case .image(let alt, let destination):
            return alt.isEmpty ? (destination ?? "") : alt
        }
    }

    static func listMarker(model: MarkdownListModel, item: MarkdownListModel.Item, index: Int) -> String {
        if let checked = item.checkbox { return checked ? "☑" : "☐" }
        return model.isOrdered ? "\(model.startIndex + index)." : "•"
    }
}

#if canImport(UIKit)

// MARK: - Attributed string

/// Builds the UIKit attributed string for a prose run, mirroring the
/// SwiftUI renderer's fonts, colors and block spacing. List markers are stored
/// as `.hapiListMarker` metadata and drawn in the margin by `ProseLayoutManager`
/// instead of being injected as `"•\t"` into the text buffer.
struct ProseAttributedBuilder {
    let theme: HapiTheme
    let typography: HapiTypography

    private var regularWeight: UIFont.Weight { typography.boldText ? .semibold : .regular }
    /// Minimum marker gutter: bullets and checkboxes sit at its leading edge.
    static let listIndent: CGFloat = 22
    /// Space between a trailing-aligned number (`10.`) and its text.
    static let markerGap: CGFloat = 6

    /// The font `ProseLayoutManager` draws markers with; gutters are sized with it.
    static func markerFont(_ typography: HapiTypography) -> UIFont {
        .monospacedDigitSystemFont(ofSize: typography.bodySize, weight: typography.boldText ? .semibold : .regular)
    }

    func build(_ blocks: [MarkdownBlockNode]) -> NSAttributedString {
        let output = NSMutableAttributedString()
        var previous: MarkdownBlockNode?
        for block in blocks {
            append(block, after: previous, level: 0, indent: 0, to: output)
            previous = block
        }
        return output
    }

    /// The gutter widens to fit the list's widest marker, so `10.` or a
    /// checkbox at accessibility sizes never runs into the text the way a
    /// fixed 22 pt gutter let them.
    private func gutterWidth(for model: MarkdownListModel) -> CGFloat {
        let attributes: [NSAttributedString.Key: Any] = [.font: Self.markerFont(typography)]
        let markers = Set(model.items.enumerated().map { index, item in
            MarkdownPlainText.listMarker(model: model, item: item, index: index)
        })
        let widest = markers.map { ($0 as NSString).size(withAttributes: attributes).width }.max() ?? 0
        return max(Self.listIndent, ceil(widest) + Self.markerGap)
    }

    private func append(_ block: MarkdownBlockNode, after previous: MarkdownBlockNode?,
                        level: Int, indent: CGFloat, to output: NSMutableAttributedString) {
        let spacing = MarkdownBlockListView.spacing(before: block, after: previous)
        switch block {
        case .paragraph(let text):
            appendParagraph(text, size: typography.bodySize, weight: regularWeight,
                            spacingBefore: spacing, indent: indent,
                            headingLevel: nil, listMarker: nil, to: output)
        case .heading(let headingLevel, let text):
            appendParagraph(text, size: typography.headingSize(headingLevel),
                            weight: typography.boldText ? .bold : .semibold,
                            spacingBefore: spacing, indent: 0,
                            headingLevel: headingLevel, listMarker: nil, to: output)
        case .list(let model):
            let gutter = gutterWidth(for: model)
            let contentIndent = indent + gutter
            for (index, item) in model.items.enumerated() {
                let marker = MarkdownPlainText.listMarker(model: model, item: item, index: index)
                let mdPrefix = MarkdownSelectionExtractor.markdownListPrefix(model: model, item: item, index: index)
                let markerInfo = ProseListMarkerInfo(
                    marker: marker,
                    markdownPrefix: mdPrefix,
                    indentLevel: level,
                    headIndent: contentIndent,
                    gutterWidth: gutter,
                    alignsTrailing: model.isOrdered && item.checkbox == nil
                )
                var itemPrevious: MarkdownBlockNode?
                for (offset, child) in item.blocks.enumerated() {
                    let childSpacing: CGFloat = offset == 0
                        ? (index == 0 ? spacing : 8)
                        : MarkdownBlockListView.spacing(before: child, after: itemPrevious)
                    if offset == 0, case .paragraph(let text) = child {
                        appendParagraph(text, size: typography.bodySize, weight: regularWeight,
                                        spacingBefore: childSpacing, indent: contentIndent,
                                        headingLevel: nil, listMarker: markerInfo, to: output)
                    } else if case .list = child {
                        // The nested list starts after the "\n" its first paragraph
                        // appends. Pointing at that separator would resolve to the
                        // parent paragraph and copy the child's indent onto it.
                        let start = output.length > 0 ? output.length + 1 : 0
                        append(child, after: offset == 0 ? nil : itemPrevious,
                               level: level + 1, indent: contentIndent, to: output)
                        adjustSpacing(of: output, at: start, to: childSpacing)
                    } else {
                        appendParagraph(plainParagraph(child), size: typography.bodySize, weight: regularWeight,
                                        spacingBefore: childSpacing, indent: contentIndent,
                                        headingLevel: nil, listMarker: offset == 0 ? markerInfo : nil, to: output)
                    }
                    itemPrevious = child
                }
            }
        default:
            break
        }
    }

    private func plainParagraph(_ block: MarkdownBlockNode) -> AttributedString {
        switch block {
        case .paragraph(let text), .heading(_, let text): text
        default: AttributedString(MarkdownPlainText.text(of: block))
        }
    }

    private func adjustSpacing(of output: NSMutableAttributedString, at location: Int, to spacing: CGFloat) {
        guard location < output.length,
              let style = output.attribute(.paragraphStyle, at: location, effectiveRange: nil) as? NSParagraphStyle,
              let copy = style.mutableCopy() as? NSMutableParagraphStyle else { return }
        copy.paragraphSpacingBefore = output.length > 0 && location == 0 ? 0 : spacing
        let range = (output.string as NSString).paragraphRange(for: NSRange(location: location, length: 0))
        output.addAttribute(.paragraphStyle, value: copy, range: range)
    }

    private func appendParagraph(_ text: AttributedString, size: CGFloat, weight: UIFont.Weight,
                                 spacingBefore: CGFloat, indent: CGFloat,
                                 headingLevel: Int?, listMarker: ProseListMarkerInfo?,
                                 to output: NSMutableAttributedString) {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = typography.bodyLineSpacing
        style.paragraphSpacingBefore = output.length == 0 ? 0 : spacingBefore
        // Markers are drawn in the leading gutter by ProseLayoutManager, so both
        // firstLineHeadIndent and headIndent align cleanly at `indent`.
        style.firstLineHeadIndent = indent
        style.headIndent = indent

        let baseFont = UIFont.systemFont(ofSize: size, weight: weight)
        let primary = UIColor(theme.textPrimary)
        let paragraph = NSMutableAttributedString()
        for run in text.runs {
            let string = String(text[run.range].characters)
            var attributes: [NSAttributedString.Key: Any] = [.foregroundColor: primary]
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.code) {
                attributes[.font] = UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize * size / typography.bodySize,
                                                                weight: weight)
                attributes[.foregroundColor] = UIColor(theme.inlineCodeForeground)
                attributes[.backgroundColor] = UIColor(theme.inlineCodeBackground)
                attributes[.hapiInlineCode] = true
            } else {
                let isBold = intent.contains(.stronglyEmphasized)
                let isItalic = intent.contains(.emphasized)
                attributes[.font] = font(base: baseFont, size: size, weight: weight,
                                         bold: isBold, italic: isItalic)
                if isBold { attributes[.hapiBold] = true }
                if isItalic { attributes[.hapiItalic] = true }
            }
            if intent.contains(.strikethrough) {
                attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                attributes[.hapiStrikethrough] = true
            }
            if let link = run.link {
                attributes[.link] = link
            }
            paragraph.append(NSAttributedString(string: string, attributes: attributes))
        }
        if output.length > 0 { output.append(NSAttributedString(string: "\n")) }
        let start = output.length
        output.append(paragraph)
        let paragraphContentRange = NSRange(location: start, length: output.length - start)
        let styleRange = NSRange(location: max(0, start - 1), length: output.length - max(0, start - 1))
        output.addAttribute(.paragraphStyle, value: style, range: styleRange)
        if paragraphContentRange.length > 0 {
            if let headingLevel {
                output.addAttribute(.hapiHeadingLevel, value: headingLevel, range: paragraphContentRange)
            }
            if let listMarker {
                output.addAttribute(.hapiListMarker, value: listMarker, range: paragraphContentRange)
            }
        }
    }

    private func font(base: UIFont, size: CGFloat, weight: UIFont.Weight, bold: Bool, italic: Bool) -> UIFont {
        var font = bold ? UIFont.systemFont(ofSize: size, weight: weight == .regular ? .bold : .heavy) : base
        if italic, let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
            font = UIFont(descriptor: descriptor, size: size)
        }
        return font
    }
}

// MARK: - Layout manager (draws list markers outside selectable text)

private final class ProseLayoutManager: NSLayoutManager {
    var markerFont: UIFont = .monospacedDigitSystemFont(ofSize: 15, weight: .regular)
    var markerColor: UIColor = .secondaryLabel

    override func drawGlyphs(forGlyphRange glyphsToShow: NSRange, at origin: CGPoint) {
        super.drawGlyphs(forGlyphRange: glyphsToShow, at: origin)
        guard let storage = textStorage, storage.length > 0 else { return }

        let charRange = characterRange(forGlyphRange: glyphsToShow, actualGlyphRange: nil)
        guard charRange.location != NSNotFound, charRange.length > 0 else { return }
        let nsString = storage.string as NSString

        storage.enumerateAttribute(.hapiListMarker, in: charRange, options: []) { value, attrRange, _ in
            guard let info = value as? ProseListMarkerInfo else { return }
            let paragraphRange = nsString.paragraphRange(for: NSRange(location: attrRange.location, length: 0))
            // Draw once at the paragraph's opening line fragment.
            guard attrRange.location == paragraphRange.location else { return }
            let glyphIndex = glyphIndexForCharacter(at: paragraphRange.location)
            guard glyphIndex < numberOfGlyphs else { return }

            let lineRect = lineFragmentRect(forGlyphAt: glyphIndex, effectiveRange: nil)
            let glyphLoc = location(forGlyphAt: glyphIndex)
            let baselineY = origin.y + lineRect.minY + glyphLoc.y
            let drawY = baselineY - markerFont.ascender

            let markerAttrs: [NSAttributedString.Key: Any] = [
                .font: markerFont,
                .foregroundColor: markerColor,
            ]
            let marker = info.marker as NSString
            // Numbers end a fixed gap before the text so `9.` and `10.` share
            // their dot column; bullets and checkboxes start the gutter.
            let markerX = info.alignsTrailing
                ? info.headIndent - ProseAttributedBuilder.markerGap - marker.size(withAttributes: markerAttrs).width
                : info.headIndent - info.gutterWidth
            marker.draw(at: CGPoint(x: origin.x + max(0, markerX), y: drawY), withAttributes: markerAttrs)
        }
    }
}

// MARK: - Multi-format pasteboard writer

private enum ProsePasteboardWriter {
    @MainActor
    static func copyRichSelection(_ attributed: NSAttributedString, range: NSRange) {
        guard range.location != NSNotFound, range.length > 0,
              range.location + range.length <= attributed.length else { return }
        let plain = MarkdownSelectionExtractor.extractPlainText(from: attributed, range: range)
        let sub = attributed.attributedSubstring(from: range)
        var item: [String: Any] = [UTType.plainText.identifier: plain]
        let subFull = NSRange(location: 0, length: sub.length)
        if let rtf = try? sub.data(from: subFull, documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf]) {
            item[UTType.rtf.identifier] = rtf
        }
        if let html = try? sub.data(from: subFull, documentAttributes: [.documentType: NSAttributedString.DocumentType.html]) {
            item[UTType.html.identifier] = html
        }
        UIPasteboard.general.setItems([item])
        #if !targetEnvironment(macCatalyst)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    @MainActor
    static func copyMarkdownSelection(_ attributed: NSAttributedString, range: NSRange) {
        let markdown = MarkdownSelectionExtractor.extractMarkdown(from: attributed, range: range)
        guard !markdown.isEmpty else { return }
        UIPasteboard.general.string = markdown
        #if !targetEnvironment(macCatalyst)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }
}

// MARK: - Text view subclass

private final class ProseTextView: UITextView {
    let proseLayoutManager: ProseLayoutManager
    private let proseTextStorage: NSTextStorage

    init() {
        let storage = NSTextStorage()
        let layoutManager = ProseLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layoutManager.addTextContainer(container)
        storage.addLayoutManager(layoutManager)
        self.proseTextStorage = storage
        self.proseLayoutManager = layoutManager
        super.init(frame: .zero, textContainer: container)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func copy(_ sender: Any?) {
        let range = selectedRange
        if range.length > 0, let attributed = attributedText {
            ProsePasteboardWriter.copyRichSelection(attributed, range: range)
        } else {
            super.copy(sender)
        }
    }
}

// MARK: - View

/// Read-only, selectable prose. Unlike `Text.textSelection`, a selection
/// here spans every paragraph of the run, survives unrelated re-renders,
/// draws list markers cleanly via `NSLayoutManager`, and offers rich Copy
/// (Plain + RTF + HTML) plus `Copy as Markdown` in the selection edit menu.
struct SelectableProseView: UIViewRepresentable {
    let blocks: [MarkdownBlockNode]
    @Environment(\.hapiTheme) private var theme
    @Environment(\.hapiTypography) private var typography
    @Environment(\.hapiOpenURL) private var hapiOpenURL

    final class Coordinator: NSObject, UITextViewDelegate {
        var open: (URL) -> Void = { _ in }
        var rendered: NSAttributedString?

        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem,
                      defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return defaultAction }
            let open = open
            return UIAction { _ in open(url) }
        }

        func textView(
            _ textView: UITextView,
            editMenuForTextIn range: NSRange,
            suggestedActions: [UIMenuElement]
        ) -> UIMenu? {
            guard range.length > 0, let attributed = textView.attributedText else {
                return UIMenu(children: suggestedActions)
            }
            let copyRich = UIAction(title: String(localized: "Copy"), image: UIImage(systemName: "doc.on.doc")) { _ in
                ProsePasteboardWriter.copyRichSelection(attributed, range: range)
            }
            let copyMarkdown = UIAction(
                title: String(localized: "Copy as Markdown"),
                image: UIImage(systemName: "doc.plaintext")
            ) { _ in
                ProsePasteboardWriter.copyMarkdownSelection(attributed, range: range)
            }

            // Replace system Copy with our multi-format Copy + Copy as Markdown,
            // keeping Look Up / Translate / Share / etc. intact.
            var filtered: [UIMenuElement] = []
            var inserted = false
            for element in suggestedActions {
                if let menu = element as? UIMenu, menu.identifier == .standardEdit {
                    var children = menu.children.filter {
                        ($0 as? UIAction)?.identifier != UIAction.Identifier("com.apple.menu.copy")
                    }
                    children.insert(contentsOf: [copyRich, copyMarkdown], at: 0)
                    filtered.append(menu.replacingChildren(children))
                    inserted = true
                } else {
                    filtered.append(element)
                }
            }
            if !inserted {
                filtered.insert(contentsOf: [copyRich, copyMarkdown], at: 0)
            }
            return UIMenu(children: filtered)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let view = ProseTextView()
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.dataDetectorTypes = []
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultHigh, for: .vertical)
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let open = hapiOpenURL
        context.coordinator.open = { open($0) }
        view.linkTextAttributes = [
            .foregroundColor: UIColor(theme.link),
            .underlineStyle: NSUnderlineStyle.single.rawValue,
        ]
        if let proseView = view as? ProseTextView {
            proseView.proseLayoutManager.markerFont = ProseAttributedBuilder.markerFont(typography)
            proseView.proseLayoutManager.markerColor = UIColor(theme.textHint)
        }
        let text = ProseAttributedBuilder(theme: theme, typography: typography).build(blocks)
        // Re-assigning identical text would drop the reader's selection.
        if context.coordinator.rendered?.isEqual(to: text) != true {
            context.coordinator.rendered = text
            view.attributedText = text
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 10_000
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: ceil(fitted.height))
    }
}
#endif
