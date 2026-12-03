import SwiftUI
#if canImport(UIKit)
import UIKit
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
/// SwiftUI renderer's fonts, colors and block spacing.
struct ProseAttributedBuilder {
    let theme: HapiTheme
    let typography: HapiTypography

    private var regularWeight: UIFont.Weight { typography.boldText ? .semibold : .regular }
    private let listIndent: CGFloat = 22

    func build(_ blocks: [MarkdownBlockNode]) -> NSAttributedString {
        let output = NSMutableAttributedString()
        var previous: MarkdownBlockNode?
        for block in blocks {
            append(block, after: previous, level: 0, to: output)
            previous = block
        }
        return output
    }

    private func append(_ block: MarkdownBlockNode, after previous: MarkdownBlockNode?,
                        level: Int, to output: NSMutableAttributedString) {
        let spacing = MarkdownBlockListView.spacing(before: block, after: previous)
        switch block {
        case .paragraph(let text):
            appendParagraph(text, size: typography.bodySize, weight: regularWeight,
                            spacingBefore: spacing, indent: indent(level), marker: nil, to: output)
        case .heading(let level, let text):
            appendParagraph(text, size: typography.headingSize(level),
                            weight: typography.boldText ? .bold : .semibold,
                            spacingBefore: spacing, indent: 0, marker: nil, to: output)
        case .list(let model):
            for (index, item) in model.items.enumerated() {
                let marker = MarkdownPlainText.listMarker(model: model, item: item, index: index)
                var itemPrevious: MarkdownBlockNode?
                for (offset, child) in item.blocks.enumerated() {
                    let childSpacing: CGFloat = offset == 0
                        ? (index == 0 ? spacing : 8)
                        : MarkdownBlockListView.spacing(before: child, after: itemPrevious)
                    if offset == 0, case .paragraph(let text) = child {
                        appendParagraph(text, size: typography.bodySize, weight: regularWeight,
                                        spacingBefore: childSpacing, indent: indent(level + 1),
                                        marker: marker, to: output)
                    } else if case .list = child {
                        let start = output.length
                        append(child, after: offset == 0 ? nil : itemPrevious, level: level + 1, to: output)
                        adjustSpacing(of: output, at: start, to: childSpacing)
                    } else {
                        appendParagraph(plainParagraph(child), size: typography.bodySize, weight: regularWeight,
                                        spacingBefore: childSpacing, indent: indent(level + 1),
                                        marker: offset == 0 ? marker : nil, to: output)
                    }
                    itemPrevious = child
                }
            }
        default:
            break
        }
    }

    private func indent(_ level: Int) -> CGFloat { CGFloat(level) * listIndent }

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
                                 spacingBefore: CGFloat, indent: CGFloat, marker: String?,
                                 to output: NSMutableAttributedString) {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = typography.bodyLineSpacing
        style.paragraphSpacingBefore = output.length == 0 ? 0 : spacingBefore
        style.firstLineHeadIndent = marker == nil ? indent : indent - listIndent
        style.headIndent = indent
        style.tabStops = [NSTextTab(textAlignment: .natural, location: indent)]
        style.defaultTabInterval = listIndent

        let baseFont = UIFont.systemFont(ofSize: size, weight: weight)
        let primary = UIColor(theme.textPrimary)
        let paragraph = NSMutableAttributedString()
        if let marker {
            paragraph.append(NSAttributedString(string: "\(marker)\t", attributes: [
                .font: UIFont.monospacedDigitSystemFont(ofSize: size, weight: weight),
                .foregroundColor: UIColor(theme.textHint),
            ]))
        }
        for run in text.runs {
            let string = String(text[run.range].characters)
            var attributes: [NSAttributedString.Key: Any] = [.foregroundColor: primary]
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.code) {
                attributes[.font] = UIFont.monospacedSystemFont(ofSize: typography.inlineCodeSize * size / typography.bodySize,
                                                                weight: weight)
                attributes[.foregroundColor] = UIColor(theme.inlineCodeForeground)
                attributes[.backgroundColor] = UIColor(theme.inlineCodeBackground)
            } else {
                attributes[.font] = font(base: baseFont, size: size, weight: weight,
                                         bold: intent.contains(.stronglyEmphasized),
                                         italic: intent.contains(.emphasized))
            }
            if intent.contains(.strikethrough) {
                attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
            }
            if let link = run.link {
                attributes[.link] = link
            }
            paragraph.append(NSAttributedString(string: string, attributes: attributes))
        }
        if output.length > 0 { output.append(NSAttributedString(string: "\n")) }
        let start = output.length
        output.append(paragraph)
        let range = NSRange(location: max(0, start - 1), length: output.length - max(0, start - 1))
        output.addAttribute(.paragraphStyle, value: style, range: range)
    }

    private func font(base: UIFont, size: CGFloat, weight: UIFont.Weight, bold: Bool, italic: Bool) -> UIFont {
        var font = bold ? UIFont.systemFont(ofSize: size, weight: weight == .regular ? .bold : .heavy) : base
        if italic, let descriptor = font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic)) {
            font = UIFont(descriptor: descriptor, size: size)
        }
        return font
    }
}

// MARK: - View

/// Read-only, selectable prose. Unlike `Text.textSelection`, a selection
/// here spans every paragraph of the run and survives unrelated re-renders.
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
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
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
