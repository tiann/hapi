import HapiClient
@testable import HapiUI
import SwiftUI
import UIKit
import XCTest
@testable import Hapi
@testable import HapiProtocol

/// The copy / share / details / time row in the real ChatModel →
/// ChatTranscriptView → recycled UIKit rows. HTTP is faked; SSE targets
/// closed loopback.
@MainActor
final class MessageActionsPresentationTests: XCTestCase {
    /// SwiftUI builds its accessibility tree lazily, so an app-hosted test
    /// cannot tap the glyphs; it drives the screen's presenters through the
    /// same environment handlers the row uses.
    private final class Handlers {
        var value: MessageActionHandlers?
    }

    private struct HandlerProbe: View {
        let handlers: Handlers
        @Environment(\.chatMessageActions) private var actions

        var body: some View {
            Color.clear.onAppear { handlers.value = actions }
        }
    }

    private struct Harness: View {
        let model: ChatModel
        let session: HubSession
        let theme: HapiTheme
        let handlers: Handlers

        var body: some View {
            NavigationStack {
                ChatTranscriptView(model: model)
                    .background(HandlerProbe(handlers: handlers))
                    .navigationTitle("HAPI · UI specimen")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolPresentations(model: model, session: session, owner: "chat", openFile: { _ in })
            }
            .hapiTypography()
            .hapiTheme(theme)
            .environment(\.colorScheme, theme.isDark ? .dark : .light)
            .environment(\.hapiMarkdownCache, model.markdownCache)
            .preferredColorScheme(theme.isDark ? .dark : .light)
        }
    }

    func testActionRowsCopyShareAndShowDetailsWithoutAddingTranscriptItems() async throws {
        let credentials = InMemoryCredentialStore()
        let payload = Data(#"{"uid":1,"exp":4102444800,"ns":"test"}"#.utf8).base64EncodedString()
        try credentials.store(HubCredentials(hubUrl: "http://127.0.0.1:1", accessToken: "test", jwt: "e30.\(payload).test"))
        let hub = try XCTUnwrap(HubSession(hubUrl: "http://127.0.0.1:1/message-actions-\(UUID().uuidString)",
                                         credentialStore: credentials, performer: MessageActionsHTTP()))
        let model = ChatModel(session: hub, sessionId: "message-actions")
        defer { model.stop(); hub.shutdown() }
        model.start()
        try await eventually { model.blocks.count == 3 && !model.isSyncingTail }

        let ids = model.blocks.map(\.stableId)
        let replyID = ids[2]
        let footers = buildMessageFooters(model.blocks)
        XCTAssertEqual(Array(footers.keys), [replyID], "One row per response; none under the user's own message")
        XCTAssertEqual(footers[replyID]?.detailLabels, ["Model: claude-opus-4-1-20250805", "Tokens: 2,600 total (2,413 in / 187 out)"])

        for theme in [HapiTheme.light, .dark] {
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
            let handlers = Handlers()
            let host = UIHostingController(rootView: Harness(model: model, session: hub, theme: theme, handlers: handlers))
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            host.view.layoutIfNeeded()
            let collection = try XCTUnwrap(findCollection(host.view))
            // History control + three blocks: action rows are not list items.
            try await eventually { collection.numberOfItems(inSection: 0) == 4 }
            try await eventually { handlers.value != nil }
            let actions = try XCTUnwrap(handlers.value)
            try await Task.sleep(for: .milliseconds(250))
            try capture(window, name: theme.isDark ? "message-actions-dark" : "message-actions-light")

            actions.showDetails(try XCTUnwrap(footers[replyID]).detailLabels)
            try await eventually { host.presentedViewController is UIAlertController }
            let alert = try XCTUnwrap(host.presentedViewController as? UIAlertController)
            XCTAssertEqual(alert.message, "Model: claude-opus-4-1-20250805\nTokens: 2,600 total (2,413 in / 187 out)")
            try capture(window, name: theme.isDark ? "message-details-dark" : "message-details-light")
            alert.dismiss(animated: false)
            try await eventually { host.presentedViewController == nil }

            actions.shareTurn(replyID)
            try await eventually { host.presentedViewController != nil }
            XCTAssertTrue(model.isInspectingContent, "Sharing pauses transcript following like any inspector")
            try await Task.sleep(for: .milliseconds(600))
            try capture(window, name: theme.isDark ? "message-share-dark" : "message-share-light")
            host.presentedViewController?.dismiss(animated: false)
            try await eventually { host.presentedViewController == nil && !model.isInspectingContent }
            XCTAssertEqual(collection.numberOfItems(inSection: 0), 4)
        }
    }

    private func eventually(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        for _ in 0..<150 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("Transcript did not settle", file: file, line: line)
    }

    private func findCollection(_ view: UIView) -> UICollectionView? {
        if let collection = view as? UICollectionView { return collection }
        return view.subviews.lazy.compactMap(findCollection).first
    }

    private func capture(_ window: UIWindow, name: String) throws {
        guard let path = ProcessInfo.processInfo.environment["HAPI_TOOL_CAPTURE"] else { return }
        let directory = URL(fileURLWithPath: path, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let image = renderer.image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
        try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("\(name).png"))
    }
}

private struct MessageActionsHTTP: HTTPPerforming {
    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        guard url.lastPathComponent == "messages" else {
            return (Data(#"{"error":"unused test endpoint"}"#.utf8),
                    HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!)
        }
        let after = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "afterAt" } == true
        let rows = messages()
        let response = MessagesResponse(messages: after ? [] : rows, page: MessagesPage(
            direction: after ? .after : .latest, limit: 200, epoch: 1, reset: false,
            nextBeforeSeq: after ? nil : rows.first?.seq, nextBeforeAt: after ? nil : rows.first?.createdAt,
            nextAfterSeq: after ? rows.last?.seq : nil, nextAfterAt: after ? rows.last?.createdAt : nil,
            snapshotHeadSeq: rows.last?.seq, snapshotHeadAt: rows.last?.createdAt, hasMore: false
        ))
        return (try JSONEncoder().encode(response), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }

    /// One Claude turn: prompt, then a reply with thinking, prose and usage.
    private func messages() -> [DecryptedMessage] {
        let user = DecryptedMessage(id: "msg-user", seq: 1,
            content: ["role": "user", "content": ["type": "text", "text": "翻页为什么会重复第一页？"]],
            createdAt: 1_755_000_000_000, invokedAt: 1_755_000_000_350)
        let reply = DecryptedMessage(id: "msg-agent", seq: 2,
            content: ["role": "agent", "content": ["type": "output", "data": [
                "type": "assistant", "isSidechain": false, "uuid": "6d1a9f30-4b2e-4c26-9d1c-a0f4c1e6b001",
                "message": [
                    "id": "msg_01", "type": "message", "role": "assistant", "model": "claude-opus-4-1-20250805",
                    "content": [
                        ["type": "thinking", "thinking": "先看游标对。"],
                        ["type": "text", "text": "修好了：游标现在同时携带 `beforeAt` 和 `beforeSeq`。"],
                    ],
                    "usage": ["input_tokens": 2413, "output_tokens": 187, "service_tier": "standard"],
                ],
            ]]],
            createdAt: 1_755_000_005_200, invokedAt: nil)
        return [user, reply]
    }
}
