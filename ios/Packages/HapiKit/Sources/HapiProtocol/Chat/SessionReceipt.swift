import Foundation

/// A `[hapi receipt]` message read back into its parts: a peer session's reply
/// the hub posted into the session that asked for it. Port of
/// `parseSessionReceiptMessage` (`shared/src/sessionReceipts.ts`), pinned by
/// `shared/fixtures/receipts/`.
public struct SessionReceipt: Equatable, Sendable {
    public struct Reply: Equatable, Sendable {
        public var text: String
        /// The rest was too long to quote.
        public var truncated: Bool
    }

    /// What became of a message that got no reply.
    public enum Unanswered: Equatable, Sendable {
        case noReply
        case canceled
        case died(reason: String)
    }

    public var childSessionId: String
    public var childName: String
    /// How many of this session's messages the receipt answers.
    public var covers: Int
    /// Oldest first.
    public var replies: [Reply]
    public var unanswered: [Unanswered]

    private static let maxQuoteLength = 8000
    private static let truncatedNote = "\n… (truncated)"

    // Names in stored receipts can hold line breaks, or a link of their own.
    private static let opening = regex(
        #"\A\[hapi receipt\] (?:Worker|The task sent to worker) ("\[([\s\S]*?)\]\(/sessions/([^)\s]+)\)")(?= (?:finished its turn\.|stopped without replying\.|was canceled before it ran\.|ended before finishing))"#
    )
    private static let outcome = regex(
        #"got no reply\.|stopped without replying\.|was canceled before it ran\.|ended before finishing(?: one of them)? \((.*?)\)\."#
    )
    private static let coverage = regex(#"This covers (\d+) messages"#)

    private static func regex(_ pattern: String) -> NSRegularExpression {
        // Compile-time constants, covered by the fixture suite.
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: pattern)
    }

    /// Nil for anything the hub did not write as a receipt; show the text as it is then.
    public init?(message: String) {
        guard message.hasPrefix("[hapi receipt] ") else { return nil }
        // UTF-16 throughout, like the web: a CRLF is one Swift `Character`.
        let text = message as NSString
        guard let match = Self.opening.firstMatch(in: message, range: NSRange(location: 0, length: text.length)) else { return nil }
        let headStart = NSMaxRange(match.range)
        let headEnd = text.range(of: "\n\n", options: .literal, range: NSRange(location: headStart, length: text.length - headStart))
        let head = headEnd.location == NSNotFound ? message : text.substring(to: headEnd.location)

        var replies: [Reply] = []
        if headEnd.location != NSNotFound {
            guard let quotes = Self.quotes(in: text, from: NSMaxRange(headEnd)) else { return nil }
            replies = quotes
        }

        // The name may say anything, these sentences included.
        let prose = head.replacingOccurrences(of: text.substring(with: match.range(at: 1)), with: "", options: .literal)
        // A second link means an old name held one that reads like the header: no telling which is the peer.
        guard !prose.contains("](/sessions/") else { return nil }
        let proseText = prose as NSString
        let proseRange = NSRange(location: 0, length: proseText.length)
        let unanswered = Self.outcome.matches(in: prose, range: proseRange).map { found -> Unanswered in
            let reason = found.range(at: 1)
            if reason.location != NSNotFound { return .died(reason: proseText.substring(with: reason)) }
            return proseText.substring(with: found.range).hasPrefix("was canceled") ? .canceled : .noReply
        }
        guard !replies.isEmpty || !unanswered.isEmpty else { return nil }

        childSessionId = text.substring(with: match.range(at: 3))
        childName = text.substring(with: match.range(at: 2))
        covers = Self.coverage.firstMatch(in: prose, range: proseRange)
            .flatMap { Int(proseText.substring(with: $0.range(at: 1))) } ?? 1
        self.replies = replies
        self.unanswered = unanswered
    }

    /// Fenced quotes up to the end of the message; nil when anything else is in between.
    private static func quotes(in text: NSString, from start: Int) -> [Reply]? {
        let marker = unichar(UInt8(ascii: ">")), newline = unichar(UInt8(ascii: "\n"))
        var replies: [Reply] = []
        var position = start
        while position < text.length {
            var bodyStart = position
            while bodyStart < text.length, text.character(at: bodyStart) == marker { bodyStart += 1 }
            guard bodyStart - position >= 5, bodyStart < text.length, text.character(at: bodyStart) == newline else { return nil }
            let closing = "\n" + text.substring(with: NSRange(location: position, length: bodyStart - position))
            bodyStart += 1

            var searchFrom = bodyStart
            var end: Int?
            while end == nil {
                let found = text.range(of: closing, options: .literal, range: NSRange(location: searchFrom, length: text.length - searchFrom))
                guard found.location != NSNotFound else { return nil }
                let after = NSMaxRange(found)
                let isLast = after == text.length
                if isLast || (after + 2 <= text.length && text.substring(with: NSRange(location: after, length: 2)) == "\n\n") {
                    let quote = text.substring(with: NSRange(location: bodyStart, length: found.location - bodyStart))
                    replies.append(reply(quote))
                    end = isLast ? after : after + 2
                } else {
                    searchFrom = found.location + 1
                }
            }
            position = end ?? text.length
        }
        return replies
    }

    private static func reply(_ quote: String) -> Reply {
        let length = (quote as NSString).length
        // A short reply can end on the same words by itself.
        guard length == maxQuoteLength + (truncatedNote as NSString).length, quote.hasSuffix(truncatedNote) else {
            return Reply(text: quote, truncated: false)
        }
        return Reply(text: (quote as NSString).substring(to: maxQuoteLength), truncated: true)
    }
}

public extension UserTextBlock {
    /// The peer reply this row holds. Only for messages the hub itself sent: a
    /// person can type the same words.
    var sessionReceipt: SessionReceipt? {
        guard meta?.objectValue?["sentFrom"]?.stringValue == "hapi-system" else { return nil }
        return SessionReceipt(message: text)
    }
}
