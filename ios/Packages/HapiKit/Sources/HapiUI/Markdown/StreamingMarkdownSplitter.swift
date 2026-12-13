import Foundation

/// Pure streaming markdown utilities:
/// 1. Detects unclosed fenced code blocks so syntax highlighting can wait until
///    the fence closes (avoiding per-token highlighter churn).
/// 2. Finds safe top-level block boundaries so a growing streaming reply can
///    seal closed prefix blocks once and only re-parse the small active tail,
///    turning O(N²) streaming parses into O(tail).
public enum StreamingMarkdownSplitter {
    private struct FenceState {
        let character: Character
        let length: Int
    }

    /// True when `markdown` ends inside an unclosed `` ``` `` or `~~~` fence.
    public static func hasUnclosedCodeFence(_ markdown: String) -> Bool {
        var openFence: FenceState?
        for rawLine in markdown.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = rawLine.hasSuffix("\r") ? rawLine.dropLast() : rawLine
            updateFenceState(&openFence, line: line)
        }
        return openFence != nil
    }

    /// True when `markdown` contains no document-wide constructs (reference link
    /// definitions or raw HTML block openers) that can retroactively change the
    /// meaning of earlier blocks.
    public static func canSplitIncrementally(_ markdown: String) -> Bool {
        var openFence: FenceState?
        for rawLine in markdown.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = rawLine.hasSuffix("\r") ? rawLine.dropLast() : rawLine
            let wasInFence = openFence != nil
            updateFenceState(&openFence, line: line)
            if wasInFence || openFence != nil { continue }
            if isReferenceDefinition(line) || isHTMLBlockOpener(line) {
                return false
            }
        }
        return true
    }

    /// Returns a safe UTF-8 byte offset `> startByteOffset` where closed top-level
    /// blocks can be sealed and parsed independently of the active tail, or `nil`
    /// if no safe boundary has been reached yet.
    ///
    /// Guarantees:
    /// - Never splits inside a fenced code block.
    /// - Never splits immediately before an indented line, list item, blockquote,
    ///   table line, or Setext underline (preserving loose lists and continuations).
    /// - Always leaves at least the final non-blank top-level block in the tail.
    /// - Bails out (`nil`) if reference link definitions or raw HTML blocks appear.
    public static func safeSealOffset(
        in markdown: String,
        from startByteOffset: Int = 0,
        minimumChunkBytes: Int = 1_024
    ) -> Int? {
        let utf8 = markdown.utf8
        guard startByteOffset >= 0, startByteOffset < utf8.count else { return nil }
        guard canSplitIncrementally(markdown) else { return nil }

        let startIndex = utf8.index(utf8.startIndex, offsetBy: startByteOffset)
        let slice = markdown[startIndex...]

        var openFence: FenceState?
        var pendingBlankEndOffset: Int?
        var closedFenceBeforeBlank = false
        var bestSealOffset: Int?

        var lineStart = slice.startIndex
        while lineStart < slice.endIndex {
            let newlineIndex = slice[lineStart...].firstIndex(of: "\n")
            let lineEnd = newlineIndex ?? slice.endIndex
            let nextLineStart = newlineIndex.map { slice.index(after: $0) } ?? slice.endIndex
            let rawLine = slice[lineStart..<lineEnd]
            let line = rawLine.hasSuffix("\r") ? rawLine.dropLast() : rawLine

            let wasInFence = openFence != nil
            updateFenceState(&openFence, line: line)
            let justClosedFence = wasInFence && openFence == nil

            if openFence == nil {
                if isBlank(line) {
                    // Track the end of a blank-line separator outside fences.
                    if nextLineStart > slice.startIndex {
                        let candidate = utf8.distance(from: utf8.startIndex, to: nextLineStart)
                        if candidate > startByteOffset {
                            pendingBlankEndOffset = candidate
                        }
                    }
                } else {
                    if let candidate = pendingBlankEndOffset {
                        let chunkSize = candidate - startByteOffset
                        let meetsSize = chunkSize >= minimumChunkBytes || closedFenceBeforeBlank
                        if meetsSize && isFreshIndependentBlockStart(line) {
                            bestSealOffset = candidate
                        }
                        pendingBlankEndOffset = nil
                        closedFenceBeforeBlank = false
                    }
                    if justClosedFence {
                        closedFenceBeforeBlank = true
                    }
                }
            } else {
                pendingBlankEndOffset = nil
                closedFenceBeforeBlank = false
            }

            lineStart = nextLineStart
        }

        return bestSealOffset
    }

    // MARK: - Line classifiers

    private static func updateFenceState(_ openFence: inout FenceState?, line: Substring) {
        let (leadingSpaces, rest) = stripUpToThreeLeadingSpaces(line)
        guard leadingSpaces <= 3, let first = rest.first, first == "`" || first == "~" else { return }
        var runLength = 0
        for ch in rest {
            if ch == first { runLength += 1 } else { break }
        }
        guard runLength >= 3 else { return }
        let trailing = rest.dropFirst(runLength)

        if let current = openFence {
            if current.character == first, runLength >= current.length,
               trailing.allSatisfy({ $0 == " " || $0 == "\t" }) {
                openFence = nil
            }
        } else {
            // Backtick info strings cannot contain backticks (CommonMark §4.5).
            if first == "`", trailing.contains("`") { return }
            openFence = FenceState(character: first, length: runLength)
        }
    }

    private static func stripUpToThreeLeadingSpaces(_ line: Substring) -> (Int, Substring) {
        var count = 0
        var idx = line.startIndex
        while idx < line.endIndex && line[idx] == " " && count < 4 {
            count += 1
            idx = line.index(after: idx)
        }
        return (count, line[idx...])
    }

    private static func isBlank(_ line: Substring) -> Bool {
        line.allSatisfy { $0 == " " || $0 == "\t" }
    }

    private static func isReferenceDefinition(_ line: Substring) -> Bool {
        let (spaces, rest) = stripUpToThreeLeadingSpaces(line)
        guard spaces <= 3, rest.first == "[" else { return false }
        guard let close = rest.firstIndex(of: "]") else { return false }
        let afterClose = rest.index(after: close)
        return afterClose < rest.endIndex && rest[afterClose] == ":"
    }

    private static func isHTMLBlockOpener(_ line: Substring) -> Bool {
        let (spaces, rest) = stripUpToThreeLeadingSpaces(line)
        guard spaces <= 3, rest.first == "<" else { return false }
        guard rest.count >= 2 else { return false }
        let second = rest[rest.index(after: rest.startIndex)]
        return second.isASCII && (second.isLetter || second == "!" || second == "?" || second == "/")
    }

    /// Conservative check: returns true only when `line` starts a fresh top-level
    /// block that cannot continue a prior list, blockquote, table, or Setext heading.
    private static func isFreshIndependentBlockStart(_ line: Substring) -> Bool {
        guard let first = line.first else { return false }
        // Indented lines might continue a loose list item.
        if first == " " || first == "\t" { return false }
        // Blockquotes or table rows.
        if first == ">" || first == "|" { return false }
        // Unordered list markers or thematic break / Setext underline (`-`, `*`, `+`, `=`).
        if first == "-" || first == "*" || first == "+" || first == "=" { return false }
        // Ordered list markers (`1. ` or `1) `).
        if first.isASCII && first.isNumber {
            var idx = line.startIndex
            var digits = 0
            while idx < line.endIndex && line[idx].isASCII && line[idx].isNumber && digits < 10 {
                digits += 1
                idx = line.index(after: idx)
            }
            if idx < line.endIndex && (line[idx] == "." || line[idx] == ")") {
                let after = line.index(after: idx)
                if after == line.endIndex || line[after] == " " || line[after] == "\t" {
                    return false
                }
            }
        }
        return true
    }
}
