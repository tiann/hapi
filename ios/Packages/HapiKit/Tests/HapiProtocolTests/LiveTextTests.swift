import Foundation
import HapiProtocol
import Testing

/// Client rules of the "Live text" section in `docs/api/client-contract/sse.md`.
@Suite("Live text")
struct LiveTextTests {
    private func delta(_ offset: Int, _ text: String, id: String = "s1") -> LiveTextDelta {
        LiveTextDelta(streamId: id, kind: .text, offset: offset, text: text)
    }

    @Test("offsets count UTF-16 units, and known text is skipped")
    func appendsByUTF16Offset() {
        var live = LiveText()
        live.apply(delta(0, "a😀"))
        live.apply(delta(3, "b"))
        live.apply(delta(1, "😀bc"))
        live.apply(delta(1, "😀"))
        #expect(live.streams.map(\.text) == ["a😀bc"])
        live.apply(delta(0, "new"))
        #expect(live.streams.map(\.text) == ["new"])
    }

    @Test("a gap drops the stream until the next full copy")
    func dropsStreamAfterGap() {
        var live = LiveText()
        live.apply(delta(0, "abc"))
        live.apply(delta(5, "f"))
        live.apply(delta(3, "d"))
        #expect(live.streams.isEmpty)
        live.apply(delta(0, "abcdef"))
        #expect(live.streams.map(\.text) == ["abcdef"])
    }

    @Test("a reconnect keeps only streams that the hub sends again")
    func reconnectDropsStaleStreams() {
        var live = LiveText()
        live.apply(delta(0, "gone"))
        live.apply(delta(0, "open", id: "s2"))
        live.markStale()
        #expect(live.streams.count == 2)
        live.apply(delta(0, "open again", id: "s2"))
        live.removeStale()
        #expect(live.streams.map(\.text) == ["open again"])
        // A long text comes back in several parts and never gets shorter.
        live.markStale()
        live.apply(delta(0, "open", id: "s2"))
        #expect(live.streams.map(\.text) == ["open again"])
        live.apply(delta(4, " again, more", id: "s2"))
        #expect(live.streams.map(\.text) == ["open again, more"])
    }

    @Test("stored messages name the streams they replace")
    func findsReplacements() {
        var live = LiveText()
        for id in ["claude", "codex", "open"] { live.apply(delta(0, "x", id: id)) }
        let claude: JSONValue = ["role": "agent", "content": ["type": "output", "data": [
            "type": "assistant", "liveStreamIds": ["claude"],
        ]]]
        let codex: JSONValue = ["role": "agent", "content": ["type": "codex", "data": [
            "type": "message", "id": "codex", "message": "x",
        ]]]
        let tool: JSONValue = ["role": "agent", "content": ["type": "codex", "data": [
            "type": "tool-call", "id": "open",
        ]]]
        let messages = [claude, codex, tool].enumerated().map { index, content in
            WindowMessage(wire: DecryptedMessage(id: "m\(index)", seq: index, content: content,
                                                 createdAt: index, invokedAt: nil))
        }
        #expect(live.replacements(in: messages) == ["claude": "m0", "codex": "m1"])
    }

    @Test("events decode, and an unknown kind is ignored")
    func decodesEvents() throws {
        func decode(_ json: String) throws -> SyncEvent {
            try JSONDecoder().decode(SyncEvent.self, from: Data(json.utf8))
        }
        #expect(try decode(#"{"type":"message-delta","sessionId":"s","streamId":"s1","kind":"text","offset":0,"text":"hi"}"#)
            == .messageDelta(namespace: nil, sessionId: "s", delta: delta(0, "hi")))
        #expect(try decode(#"{"type":"message-delta-end","sessionId":"s","streamId":"s1"}"#)
            == .messageDeltaEnd(namespace: nil, sessionId: "s", streamId: "s1"))
        #expect(try decode(#"{"type":"message-delta","sessionId":"s","streamId":"s1","kind":"plan","offset":0,"text":"hi"}"#)
            == .unknown(type: "message-delta", namespace: nil))
    }
}
