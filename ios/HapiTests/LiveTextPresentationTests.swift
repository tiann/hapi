import HapiClient
import HapiUI
import XCTest
@testable import Hapi
@testable import HapiProtocol

/// Live text in the real ChatSession → ChatModel path. HTTP is faked; SSE
/// targets closed loopback, so the test delivers the events itself.
@MainActor
final class LiveTextPresentationTests: XCTestCase {
    func testStoredMessageTakesOverTheLiveRow() async throws {
        let credentials = InMemoryCredentialStore()
        let payload = Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()
        try credentials.store(HubCredentials(hubUrl: "http://127.0.0.1:1", accessToken: "test", jwt: "e30.\(payload).test"))
        let hub = try XCTUnwrap(HubSession(hubUrl: "http://127.0.0.1:1/live-text-\(UUID().uuidString)",
                                         credentialStore: credentials, performer: LiveTextHTTP()))
        let model = ChatModel(session: hub, sessionId: "live-text")
        defer { model.stop(); hub.shutdown() }
        model.start()
        try await eventually { model.blocks.count == 1 && !model.isSyncingTail }

        await model.chat.handle(.event(.messageDelta(namespace: nil, sessionId: "live-text",
            delta: LiveTextDelta(streamId: "stream", kind: .reasoning, offset: 0, text: "Reading"))))
        await model.chat.handle(.event(.messageDelta(namespace: nil, sessionId: "live-text",
            delta: LiveTextDelta(streamId: "stream", kind: .reasoning, offset: 7, text: " the code"))))
        try await eventually { self.reasoning(model.transcriptMessageRows.last) == "Reading the code" }
        XCTAssertEqual(model.transcriptMessageRows.map(\.id).last, "stream")
        XCTAssertEqual(model.blocks.count, 1, "Live text is not part of the stored conversation")
        model.presentationState.values[.init(id: "stream", field: "expanded")] = true

        await model.chat.handle(.event(.messageReceived(namespace: nil, sessionId: "live-text", message: reply)))
        try await eventually { model.blocks.count == 2 }
        XCTAssertEqual(model.transcriptMessageRows.count, 2, "The live row and its message never show together")
        XCTAssertEqual(model.transcriptMessageRows.last?.id, "stream", "The message keeps the reader's row")
        XCTAssertEqual(reasoning(model.transcriptMessageRows.last), "Reading the code.")
        let stored = try XCTUnwrap(model.blocks.last).stableId
        XCTAssertEqual(model.presentationState.values[.init(id: stored, field: "expanded")] as? Bool, true)
    }

    private var reply: DecryptedMessage {
        DecryptedMessage(id: "reply", seq: 2, content: ["role": "agent", "content": ["type": "output", "data": [
            "type": "assistant", "isSidechain": false, "uuid": "6d1a9f30-4b2e-4c26-9d1c-a0f4c1e6b001",
            "liveStreamIds": ["stream"],
            "message": [
                "id": "msg_01", "type": "message", "role": "assistant", "model": "claude",
                "content": [["type": "thinking", "thinking": "Reading the code."]],
            ],
        ]]], createdAt: 1_755_000_005_200)
    }

    private func reasoning(_ row: TranscriptRow?) -> String? {
        switch row {
        case .withActions(let inner, _), .replacingLiveText(let inner, _): return reasoning(inner)
        case .message(.block(.agentReasoning(let block)), _): return block.text
        default: return nil
        }
    }

    private func eventually(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        for _ in 0..<150 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("Transcript did not settle", file: file, line: line)
    }
}

private struct LiveTextHTTP: HTTPPerforming {
    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        guard url.lastPathComponent == "messages" else {
            return (Data(#"{"error":"unused test endpoint"}"#.utf8),
                    HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
        let after = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "afterAt" } == true
        let prompt = DecryptedMessage(id: "prompt", seq: 1,
            content: ["role": "user", "content": ["type": "text", "text": "Why?"]],
            createdAt: 1_755_000_000_000, invokedAt: 1_755_000_000_350)
        let response = MessagesResponse(messages: after ? [] : [prompt], page: MessagesPage(
            direction: after ? .after : .latest, limit: 200, epoch: 1, reset: false,
            nextBeforeSeq: after ? nil : 1, nextBeforeAt: after ? nil : prompt.createdAt,
            nextAfterSeq: after ? 1 : nil, nextAfterAt: after ? prompt.createdAt : nil,
            snapshotHeadSeq: 1, snapshotHeadAt: prompt.createdAt, hasMore: false
        ))
        return (try JSONEncoder().encode(response), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
