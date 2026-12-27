import Foundation
@testable import HapiProtocol
import Testing

/// Conformance with `shared/fixtures/receipts/`: reading a `[hapi receipt]`
/// message gives what the web's parser gives.
@Suite("Session receipts")
struct SessionReceiptTests {
    private struct Document: Decodable {
        let fixtureVersion: Int
        let text: String
        let expected: JSONValue
    }

    private static let directory = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("../../../shared/fixtures/receipts")
        .standardizedFileURL

    static let names: [String] = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
        .filter { $0.hasSuffix(".json") }
        .sorted()

    @Test func fixturesAreOnDisk() {
        #expect(!Self.names.isEmpty)
    }

    @Test(arguments: names) func fixture(_ name: String) throws {
        let document = try JSONDecoder().decode(Document.self, from: Data(contentsOf: Self.directory.appendingPathComponent(name)))
        #expect(document.fixtureVersion <= 2)
        #expect(Self.project(SessionReceipt(message: document.text)) == document.expected)
    }

    @Test func onlyMessagesFromTheHubAreReceipts() throws {
        let data = try Data(contentsOf: Self.directory.appendingPathComponent("single-reply.json"))
        let text = try JSONDecoder().decode(Document.self, from: data).text
        func block(_ sentFrom: String?) -> UserTextBlock {
            UserTextBlock(
                id: "u", localId: nil, createdAt: 0, invokedAt: nil, text: text, attachments: nil, status: nil,
                originalText: nil, meta: sentFrom.map { .object(["sentFrom": .string($0)]) }
            )
        }
        #expect(block("hapi-system").sessionReceipt != nil)
        #expect(block("webapp").sessionReceipt == nil)
        #expect(block(nil).sessionReceipt == nil)
    }

    private static func project(_ receipt: SessionReceipt?) -> JSONValue {
        guard let receipt else { return .null }
        return .object([
            "childSessionId": .string(receipt.childSessionId),
            "childName": .string(receipt.childName),
            "covers": .number(Double(receipt.covers)),
            "replies": .array(receipt.replies.map {
                .object(["text": .string($0.text), "truncated": .bool($0.truncated)])
            }),
            "unanswered": .array(receipt.unanswered.map {
                switch $0 {
                case .noReply: .object(["type": .string("no-reply")])
                case .canceled: .object(["type": .string("canceled")])
                case .died(let reason): .object(["type": .string("died"), "reason": .string(reason)])
                }
            })
        ])
    }
}
