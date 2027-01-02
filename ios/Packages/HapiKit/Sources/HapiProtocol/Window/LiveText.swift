import Foundation

public enum LiveTextKind: String, Codable, Sendable {
    case text
    case reasoning
}

/// Payload of a `message-delta` event: text the agent is still writing.
public struct LiveTextDelta: Codable, Equatable, Sendable {
    public var streamId: String
    public var kind: LiveTextKind
    /// Where `text` starts, in UTF-16 code units. 0 replaces the whole stream.
    public var offset: Int
    public var text: String

    public init(streamId: String, kind: LiveTextKind, offset: Int, text: String) {
        self.streamId = streamId
        self.kind = kind
        self.offset = offset
        self.text = text
    }
}

/// One answer or reasoning block the agent is still writing.
public struct LiveTextStream: Equatable, Sendable, Identifiable {
    public let id: String
    public let kind: LiveTextKind
    public fileprivate(set) var text: String
    /// UTF-16 length received on this connection. After a reconnect `text` is
    /// longer until the hub has sent the old part again.
    public fileprivate(set) var length: Int
    fileprivate var isStale = false

    /// The stream as a transcript block, under the stream's id.
    public var block: ChatBlock {
        switch kind {
        case .text: .agentText(AgentTextBlock(id: id, createdAt: 0, text: text))
        case .reasoning: .agentReasoning(AgentReasoningBlock(id: id, createdAt: 0, text: text))
        }
    }
}

/// The open live streams of one session (`docs/api/client-contract/sse.md`,
/// "Live text"). Never stored: the completed message is the only record.
public struct LiveText: Equatable, Sendable {
    public private(set) var streams: [LiveTextStream] = []

    public init() {}

    public var isEmpty: Bool { streams.isEmpty }

    public mutating func apply(_ delta: LiveTextDelta) {
        let index = streams.firstIndex { $0.id == delta.streamId }
        if delta.offset == 0 {
            if let index, streams[index].isStale, streams[index].text.utf16.starts(with: delta.text.utf16) {
                streams[index].length = delta.text.utf16.count
                streams[index].isStale = false
                return
            }
            let stream = LiveTextStream(id: delta.streamId, kind: delta.kind,
                                        text: delta.text, length: delta.text.utf16.count)
            if let index { streams[index] = stream } else { streams.append(stream) }
            return
        }
        guard let index else { return }
        let known = streams[index].length - delta.offset
        guard known >= 0 else {
            // Text is missing: wait for the next full copy.
            streams.remove(at: index)
            return
        }
        let units = delta.text.utf16
        guard known < units.count else { return }
        let new = units.dropFirst(known)
        let shown = streams[index].text.utf16
        if !shown.dropFirst(streams[index].length).starts(with: new) {
            let received = shown.prefix(streams[index].length)
            streams[index].text = String(decoding: Array(received) + Array(new), as: UTF16.self)
        }
        streams[index].length += new.count
    }

    public mutating func end(_ streamId: String) {
        streams.removeAll { $0.id == streamId }
    }

    /// After a reconnect the hub sends every open stream again. Keeping the
    /// old text until then avoids a blink; `removeStale()` drops the rest.
    public mutating func markStale() {
        for index in streams.indices { streams[index].isStale = true }
    }

    public mutating func removeStale() {
        streams.removeAll(where: \.isStale)
    }

    /// Streams that `messages` replace, with the id of the message.
    public func replacements(in messages: [WindowMessage]) -> [String: String] {
        guard !streams.isEmpty else { return [:] }
        let open = Set(streams.map(\.id))
        var result: [String: String] = [:]
        for message in messages {
            for id in completedLiveStreamIds(message.content) where open.contains(id) {
                result[id] = message.id
            }
        }
        return result
    }
}

/// Port of `getCompletedLiveStreamIds`: the live streams this message replaces.
public func completedLiveStreamIds(_ content: JSONValue) -> [String] {
    guard let record = unwrapRoleWrappedRecordEnvelope(content), record.role == "agent",
          let payload = record.content.objectValue, let data = payload["data"]?.objectValue
    else { return [] }
    switch payload["type"]?.stringValue {
    case "output":
        guard case .array(let ids)? = data["liveStreamIds"] else { return [] }
        return ids.compactMap(\.stringValue)
    case "codex":
        guard ["message", "reasoning"].contains(data["type"]?.stringValue),
              let id = data["id"]?.stringValue, !id.jsTrimmed.isEmpty
        else { return [] }
        return [id]
    default:
        return []
    }
}
