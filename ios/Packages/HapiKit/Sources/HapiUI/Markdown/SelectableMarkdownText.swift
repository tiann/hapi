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

    private let regularWeight: UIFont.Weight
    private let primaryColor: UIColor
    private let inlineCodeForeground: UIColor
    private let inlineCodeBackground: UIColor
    private let bodyFont: UIFont
    private let boldBodyFont: UIFont
    private let italicBodyFont: UIFont
    private let boldItalicBodyFont: UIFont
    private let inlineCodeBodyFont: UIFont
    private let markerMeasureAttributes: [NSAttributedString.Key: Any]

    /// Minimum marker gutter: bullets and checkboxes sit at its leading edge.
    static let listIndent: CGFloat = 22
    /// Space between a trailing-aligned number (`10.`) and its text.
    static let markerGap: CGFloat = 6
    private let newline = NSAttributedString(string: "\n")

    init(theme: HapiTheme, typography: HapiTypography) {
        self.theme = theme
        self.typography = typography
        let weight: UIFont.Weight = typography.boldText ? .semibold : .regular
        self.regularWeight = weight
        self.primaryColor = UIColor(theme.textPrimary)
        self.inlineCodeForeground = UIColor(theme.inlineCodeForeground)
        self.inlineCodeBackground = UIColor(theme.inlineCodeBackground)
        let base = UIFont.systemFont(ofSize: typography.bodySize, weight: weight)
        self.bodyFont = base
        self.boldBodyFont = Self.resolveFont(base: base, size: typography.bodySize, weight: weight, bold: true, italic: false)
        self.italicBodyFont = Self.resolveFont(base: base, size: typography.bodySize, weight: weight, bold: false, italic: true)
        self.boldItalicBodyFont = Self.resolveFont(base: base, size: typography.bodySize, weight: weight, bold: true, italic: true)
        self.inlineCodeBodyFont = UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize, weight: weight)
        self.markerMeasureAttributes = [.font: Self.markerFont(typography)]
    }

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
        let markers = Set(model.items.enumerated().map { index, item in
            MarkdownPlainText.listMarker(model: model, item: item, index: index)
        })
        let widest = markers.map { ($0 as NSString).size(withAttributes: markerMeasureAttributes).width }.max() ?? 0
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

        let isBody = (size == typography.bodySize && weight == regularWeight)
        let baseFont = isBody ? bodyFont : UIFont.systemFont(ofSize: size, weight: weight)
        let paragraph = NSMutableAttributedString()
        for run in text.runs {
            let string = String(text[run.range].characters)
            var attributes: [NSAttributedString.Key: Any] = [.foregroundColor: primaryColor]
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.code) {
                attributes[.font] = isBody
                    ? inlineCodeBodyFont
                    : UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize * size / typography.bodySize,
                                                  weight: weight)
                attributes[.foregroundColor] = inlineCodeForeground
                attributes[.backgroundColor] = inlineCodeBackground
                attributes[.hapiInlineCode] = true
            } else {
                let isBold = intent.contains(.stronglyEmphasized)
                let isItalic = intent.contains(.emphasized)
                if isBody {
                    switch (isBold, isItalic) {
                    case (false, false): attributes[.font] = bodyFont
                    case (true, false): attributes[.font] = boldBodyFont
                    case (false, true): attributes[.font] = italicBodyFont
                    case (true, true): attributes[.font] = boldItalicBodyFont
                    }
                } else {
                    attributes[.font] = Self.resolveFont(base: baseFont, size: size, weight: weight,
                                                         bold: isBold, italic: isItalic)
                }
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
        if output.length > 0 { output.append(newline) }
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

    private static func resolveFont(base: UIFont, size: CGFloat, weight: UIFont.Weight, bold: Bool, italic: Bool) -> UIFont {
        var font = bold ? UIFont.systemFont(ofSize: size, weight: weight == .regular ? .bold : .heavy) : base
        if italic, let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
            font = UIFont(descriptor: descriptor, size: size)
        }
        return font
    }
}

// MARK: - Bounded attributed-string & measured-height cache

/// Caches built `NSAttributedString`s and width-keyed measured heights for
/// immutable prose runs (`SelectableProseView`). Every hit verifies exact
/// equality on `(blocks, theme, typography)` so collisions are impossible and
/// Dynamic Type / Bold Text / theme / width changes always invalidate cleanly.
@MainActor
fileprivate final class ProseRenderCache {
    static let shared = ProseRenderCache()

    struct ThemeKey: Equatable {
        let isDark: Bool
        let textPrimary: Color
        let inlineCodeForeground: Color
        let inlineCodeBackground: Color
        let link: Color
        let textHint: Color

        init(_ theme: HapiTheme) {
            isDark = theme.isDark
            textPrimary = theme.textPrimary
            inlineCodeForeground = theme.inlineCodeForeground
            inlineCodeBackground = theme.inlineCodeBackground
            link = theme.link
            textHint = theme.textHint
        }
    }

    final class Entry {
        let blocks: [MarkdownBlockNode]
        let theme: ThemeKey
        let typography: HapiTypography
        let attributed: NSAttributedString
        private var heights: [Int: CGFloat] = [:]

        init(blocks: [MarkdownBlockNode], theme: ThemeKey, typography: HapiTypography, attributed: NSAttributedString) {
            self.blocks = blocks
            self.theme = theme
            self.typography = typography
            self.attributed = attributed
        }

        func height(forWidthKey key: Int) -> CGFloat? {
            heights[key]
        }

        func setHeight(_ height: CGFloat, forWidthKey key: Int) {
            if heights.count >= 4, heights[key] == nil {
                heights.removeAll(keepingCapacity: true)
            }
            heights[key] = height
        }
    }

    private let cache: NSCache<NSString, Entry> = {
        let cache = NSCache<NSString, Entry>()
        cache.countLimit = 400
        return cache
    }()

    func entry(for blocks: [MarkdownBlockNode], theme: HapiTheme, typography: HapiTypography) -> Entry {
        let themeKey = ThemeKey(theme)
        let key = cacheKey(blocks: blocks, theme: themeKey, typography: typography)
        if let hit = cache.object(forKey: key),
           hit.blocks == blocks,
           hit.theme == themeKey,
           hit.typography == typography {
            return hit
        }
        let attributed = ProseAttributedBuilder(theme: theme, typography: typography).build(blocks)
        let entry = Entry(blocks: blocks, theme: themeKey, typography: typography, attributed: attributed)
        cache.setObject(entry, forKey: key)
        return entry
    }

    private func cacheKey(blocks: [MarkdownBlockNode], theme: ThemeKey, typography: HapiTypography) -> NSString {
        var hasher = Hasher()
        hasher.combine(blocks.count)
        for block in blocks {
            hashBlock(block, into: &hasher)
        }
        hasher.combine(theme.isDark)
        hasher.combine(typography.bodyScale)
        hasher.combine(typography.codeScale)
        hasher.combine(typography.captionScale)
        hasher.combine(typography.boldText)
        return "\(hasher.finalize())|\(blocks.count)" as NSString
    }

    private func hashBlock(_ block: MarkdownBlockNode, into hasher: inout Hasher) {
        switch block {
        case .paragraph(let text):
            hasher.combine(0)
            hasher.combine(text)
        case .heading(let level, let text):
            hasher.combine(1)
            hasher.combine(level)
            hasher.combine(text)
        case .list(let model):
            hasher.combine(2)
            hasher.combine(model.isOrdered)
            hasher.combine(model.startIndex)
            hasher.combine(model.items.count)
            for item in model.items {
                hasher.combine(item.checkbox)
                hasher.combine(item.blocks.count)
                for child in item.blocks {
                    hashBlock(child, into: &hasher)
                }
            }
        default:
            hasher.combine(9)
        }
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
        var blocks: [MarkdownBlockNode]?
        var theme: HapiTheme?
        var typography: HapiTypography?
        fileprivate var cacheEntry: ProseRenderCache.Entry?
        var lastFittedWidthKey: Int?
        var lastFittedHeight: CGFloat?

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
        syncContentIfNeeded(view: view, context: context)
    }

    private func syncContentIfNeeded(view: UITextView, context: Context) {
        let themeChanged = context.coordinator.theme != theme
        let typographyChanged = context.coordinator.typography != typography
        let blocksChanged = context.coordinator.blocks != blocks
        guard themeChanged || typographyChanged || blocksChanged else { return }

        if themeChanged {
            view.linkTextAttributes = [
                .foregroundColor: UIColor(theme.link),
                .underlineStyle: NSUnderlineStyle.single.rawValue,
            ]
        }
        if (themeChanged || typographyChanged), let proseView = view as? ProseTextView {
            proseView.proseLayoutManager.markerFont = ProseAttributedBuilder.markerFont(typography)
            proseView.proseLayoutManager.markerColor = UIColor(theme.textHint)
        }

        let entry = ProseRenderCache.shared.entry(for: blocks, theme: theme, typography: typography)
        context.coordinator.theme = theme
        context.coordinator.typography = typography
        context.coordinator.blocks = blocks
        context.coordinator.cacheEntry = entry

        // Re-assigning identical text would drop the reader's selection.
        let textChanged = context.coordinator.rendered !== entry.attributed
            && context.coordinator.rendered?.isEqual(to: entry.attributed) != true
        if textChanged {
            context.coordinator.rendered = entry.attributed
            view.attributedText = entry.attributed
            context.coordinator.lastFittedWidthKey = nil
            context.coordinator.lastFittedHeight = nil
        } else if typographyChanged {
            context.coordinator.lastFittedWidthKey = nil
            context.coordinator.lastFittedHeight = nil
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        syncContentIfNeeded(view: uiView, context: context)
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? 10_000
        let widthKey = Int((width * 2).rounded())
        if context.coordinator.lastFittedWidthKey == widthKey,
           let height = context.coordinator.lastFittedHeight {
            return CGSize(width: width, height: height)
        }
        if let cachedHeight = context.coordinator.cacheEntry?.height(forWidthKey: widthKey) {
            context.coordinator.lastFittedWidthKey = widthKey
            context.coordinator.lastFittedHeight = cachedHeight
            return CGSize(width: width, height: cachedHeight)
        }
        let fitted = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let height = ceil(fitted.height)
        context.coordinator.lastFittedWidthKey = widthKey
        context.coordinator.lastFittedHeight = height
        context.coordinator.cacheEntry?.setHeight(height, forWidthKey: widthKey)
        return CGSize(width: width, height: height)
    }
}
#endif
