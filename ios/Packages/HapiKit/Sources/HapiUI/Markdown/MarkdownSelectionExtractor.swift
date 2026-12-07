import Foundation
import SwiftUI

/// Platform-neutral metadata for a list item's visual marker and Markdown prefix,
/// attached as a custom `NSAttributedString` attribute so `ProseLayoutManager`
/// can draw markers outside the selectable text stream (no `•\t` copy pollution)
/// and `MarkdownSelectionExtractor` can reconstruct clean Markdown lists.
public struct ProseListMarkerInfo: Hashable, Sendable {
    public let marker: String
    public let markdownPrefix: String
    public let indentLevel: Int
    public let headIndent: CGFloat
    /// Width of the marker column that ends at `headIndent`.
    public let gutterWidth: CGFloat
    /// Ordered numbers end just before the text instead of starting the gutter.
    public let alignsTrailing: Bool

    public init(marker: String, markdownPrefix: String, indentLevel: Int, headIndent: CGFloat,
                gutterWidth: CGFloat = 22, alignsTrailing: Bool = false) {
        self.marker = marker
        self.markdownPrefix = markdownPrefix
        self.indentLevel = indentLevel
        self.headIndent = headIndent
        self.gutterWidth = gutterWidth
        self.alignsTrailing = alignsTrailing
    }
}

public extension NSAttributedString.Key {
    static let hapiListMarker = NSAttributedString.Key("hapi.markdown.listMarker")
    static let hapiHeadingLevel = NSAttributedString.Key("hapi.markdown.headingLevel")
    static let hapiInlineCode = NSAttributedString.Key("hapi.markdown.inlineCode")
    static let hapiBold = NSAttributedString.Key("hapi.markdown.bold")
    static let hapiItalic = NSAttributedString.Key("hapi.markdown.italic")
    static let hapiStrikethrough = NSAttributedString.Key("hapi.markdown.strikethrough")
}

/// Reconstructs clean Markdown (and clean plain text without list marker tabs)
/// from any selected range of an annotated `NSAttributedString` produced by
/// `ProseAttributedBuilder`.
public enum MarkdownSelectionExtractor {
    /// Extract clean Markdown for `range` inside `attributed`.
    public static func extractMarkdown(from attributed: NSAttributedString, range: NSRange) -> String {
        let fullLength = attributed.length
        guard fullLength > 0, range.location != NSNotFound, range.length > 0 else { return "" }
        let clampedStart = min(max(0, range.location), fullLength)
        let clampedEnd = min(fullLength, clampedStart + range.length)
        guard clampedEnd > clampedStart else { return "" }

        let nsString = attributed.string as NSString
        var outputLines: [(text: String, isListItem: Bool)] = []
        var cursor = clampedStart

        while cursor < clampedEnd {
            let paragraphRange = nsString.paragraphRange(for: NSRange(location: cursor, length: 0))
            let paragraphContentEnd: Int
            if paragraphRange.upperBound > paragraphRange.location,
               nsString.character(at: paragraphRange.upperBound - 1) == 0x0A {
                paragraphContentEnd = paragraphRange.upperBound - 1
            } else {
                paragraphContentEnd = paragraphRange.upperBound
            }

            let sliceStart = max(cursor, paragraphRange.location)
            let sliceEnd = min(clampedEnd, paragraphContentEnd)
            let startsAtParagraphStart = sliceStart == paragraphRange.location

            if sliceStart < sliceEnd {
                let sliceRange = NSRange(location: sliceStart, length: sliceEnd - sliceStart)
                var line = ""
                var isListItem = false

                if startsAtParagraphStart {
                    if let level = attributed.attribute(.hapiHeadingLevel, at: sliceStart, effectiveRange: nil) as? Int,
                       (1...6).contains(level) {
                        line += String(repeating: "#", count: level) + " "
                    } else if let marker = attributed.attribute(.hapiListMarker, at: sliceStart, effectiveRange: nil) as? ProseListMarkerInfo {
                        let indentSpaces = String(repeating: "  ", count: max(0, marker.indentLevel))
                        line += indentSpaces + marker.markdownPrefix
                        isListItem = true
                    }
                }

                line += serializeRuns(in: attributed, range: sliceRange)
                outputLines.append((line, isListItem))
            }

            cursor = max(paragraphRange.upperBound, cursor + 1)
        }

        var result = ""
        for (idx, item) in outputLines.enumerated() {
            if idx > 0 {
                let prev = outputLines[idx - 1]
                result += (prev.isListItem && item.isListItem) ? "\n" : "\n\n"
            }
            result += item.text
        }
        return result
    }

    /// Plain text for `range`, guaranteed free of synthetic `•\t` characters
    /// because list markers are drawn by `ProseLayoutManager`.
    public static func extractPlainText(from attributed: NSAttributedString, range: NSRange) -> String {
        let fullLength = attributed.length
        guard fullLength > 0, range.location != NSNotFound, range.length > 0 else { return "" }
        let clampedStart = min(max(0, range.location), fullLength)
        let clampedEnd = min(fullLength, clampedStart + range.length)
        guard clampedEnd > clampedStart else { return "" }
        return (attributed.string as NSString).substring(
            with: NSRange(location: clampedStart, length: clampedEnd - clampedStart)
        )
    }

    /// Build a lightweight, platform-independent annotated `NSAttributedString`
    /// from prose blocks (mirrors `ProseAttributedBuilder`'s metadata keys; used
    /// directly in cross-platform unit tests).
    public static func buildMetadataAttributedString(from blocks: [MarkdownBlockNode]) -> NSAttributedString {
        let output = NSMutableAttributedString()
        for block in blocks {
            appendMetadata(block, level: 0, to: output)
        }
        return output
    }

    private static func appendMetadata(_ block: MarkdownBlockNode, level: Int, to output: NSMutableAttributedString) {
        switch block {
        case .paragraph(let text):
            appendParagraphMetadata(text, headingLevel: nil, listMarker: nil, to: output)
        case .heading(let headingLevel, let text):
            appendParagraphMetadata(text, headingLevel: headingLevel, listMarker: nil, to: output)
        case .list(let model):
            for (index, item) in model.items.enumerated() {
                let marker = MarkdownPlainText.listMarker(model: model, item: item, index: index)
                let mdPrefix = markdownListPrefix(model: model, item: item, index: index)
                let markerInfo = ProseListMarkerInfo(
                    marker: marker,
                    markdownPrefix: mdPrefix,
                    indentLevel: level,
                    headIndent: CGFloat(level + 1) * 22
                )
                for (offset, child) in item.blocks.enumerated() {
                    if offset == 0, case .paragraph(let text) = child {
                        appendParagraphMetadata(text, headingLevel: nil, listMarker: markerInfo, to: output)
                    } else if case .list = child {
                        appendMetadata(child, level: level + 1, to: output)
                    } else if case .paragraph(let text) = child {
                        appendParagraphMetadata(text, headingLevel: nil, listMarker: nil, to: output)
                    }
                }
            }
        default:
            break
        }
    }

    static func markdownListPrefix(model: MarkdownListModel, item: MarkdownListModel.Item, index: Int) -> String {
        if let checked = item.checkbox {
            return checked ? "- [x] " : "- [ ] "
        }
        return model.isOrdered ? "\(model.startIndex + index). " : "- "
    }

    private static func appendParagraphMetadata(
        _ text: AttributedString,
        headingLevel: Int?,
        listMarker: ProseListMarkerInfo?,
        to output: NSMutableAttributedString
    ) {
        if output.length > 0 { output.append(NSAttributedString(string: "\n")) }
        let start = output.length
        for run in text.runs {
            let chunk = String(text[run.range].characters)
            var attrs: [NSAttributedString.Key: Any] = [:]
            let intent = run.inlinePresentationIntent ?? []
            if intent.contains(.code) { attrs[.hapiInlineCode] = true }
            if intent.contains(.stronglyEmphasized) { attrs[.hapiBold] = true }
            if intent.contains(.emphasized) { attrs[.hapiItalic] = true }
            if intent.contains(.strikethrough) { attrs[.hapiStrikethrough] = true }
            if let link = run.link { attrs[.link] = link }
            output.append(NSAttributedString(string: chunk, attributes: attrs))
        }
        let range = NSRange(location: start, length: output.length - start)
        if range.length > 0 {
            if let headingLevel { output.addAttribute(.hapiHeadingLevel, value: headingLevel, range: range) }
            if let listMarker { output.addAttribute(.hapiListMarker, value: listMarker, range: range) }
        }
    }

    private static func serializeRuns(in attributed: NSAttributedString, range: NSRange) -> String {
        var result = ""
        attributed.enumerateAttributes(in: range, options: []) { attrs, runRange, _ in
            let raw = (attributed.string as NSString).substring(with: runRange)
            guard !raw.isEmpty else { return }

            let isCode = (attrs[.hapiInlineCode] as? Bool) == true
            let isBold = (attrs[.hapiBold] as? Bool) == true
            let isItalic = (attrs[.hapiItalic] as? Bool) == true
            let isStrike = (attrs[.hapiStrikethrough] as? Bool) == true
            let linkURL: URL? = (attrs[.link] as? URL) ?? (attrs[.link] as? String).flatMap(URL.init(string:))

            var formatted = raw
            if isCode {
                formatted = wrapInlineCode(raw)
            } else {
                if isBold && isItalic {
                    formatted = "***\(formatted)***"
                } else if isBold {
                    formatted = "**\(formatted)**"
                } else if isItalic {
                    formatted = "*\(formatted)*"
                }
                if isStrike {
                    formatted = "~~\(formatted)~~"
                }
            }

            if let url = linkURL,
               let scheme = url.scheme?.lowercased(),
               scheme != FilePathLink.urlScheme,
               scheme != SessionPathLink.urlScheme {
                let target = url.absoluteString
                // Avoid redundant `[https://x](https://x)` for bare autolinks.
                if raw == target && !isCode && !isBold && !isItalic && !isStrike {
                    formatted = target
                } else {
                    formatted = "[\(formatted)](\(target))"
                }
            }
            result += formatted
        }
        return result
    }

    private static func wrapInlineCode(_ code: String) -> String {
        if !code.contains("`") {
            return "`\(code)`"
        }
        let fence = "``"
        let needsSpace = code.hasPrefix("`") || code.hasSuffix("`")
        return needsSpace ? "\(fence) \(code) \(fence)" : "\(fence)\(code)\(fence)"
    }
}
