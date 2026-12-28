@testable import HapiProtocol
import HapiUI
import SwiftUI
import UIKit
import XCTest
@testable import Hapi

@MainActor
final class SessionReceiptPresentationTests: XCTestCase {
    private func message(_ replies: [String], covers: Int = 1, sentFrom: String = "hapi-system") -> UserTextBlock {
        let coverage = covers > 1 ? " This covers \(covers) messages you sent it." : ""
        let quotes = replies.map { ">>>>>\n\($0)\n>>>>>" }.joined(separator: "\n\n")
        return UserTextBlock(
            id: "receipt-\(replies.count)-\(covers)", localId: nil, createdAt: 0, invokedAt: 0,
            text: "[hapi receipt] Worker \"[Fix the parser](/sessions/peer-1)\" finished its turn.\(coverage) Quoted below.\n\n\(quotes)",
            meta: .object(["sentFrom": .string(sentFrom)])
        )
    }

    private func height(_ block: UserTextBlock, state: ChatPresentationState = ChatPresentationState()) -> CGFloat {
        let host = UIHostingController(rootView: ChatSubBlockView(block: .userText(block), basePath: nil)
            .environment(\.chatPresentationState, state)
            .frame(width: 366))
        return host.sizeThatFits(in: CGSize(width: 366, height: CGFloat.greatestFiniteMagnitude)).height
    }

    func testFileLinksOpenInTheNamedSessionsWorkspace() async throws {
        let files = expectation(description: "file opened")
        let others = expectation(description: "other links passed on")
        let web = try XCTUnwrap(URL(string: "https://example.com/a"))
        let action = sessionFileLinkAction(sessionId: "peer-1", openFile: { sessionId, link in
            XCTAssertEqual(sessionId, "peer-1")
            XCTAssertEqual(link, FilePathLink(path: "docs/plan.md", line: 12))
            files.fulfill()
        }, openURL: HapiOpenURLAction { url in
            XCTAssertEqual(url, web)
            others.fulfill()
        })
        action(try XCTUnwrap(FilePathLink(path: "docs/plan.md", line: 12).url))
        action(web)
        await fulfillment(of: [files, others], timeout: 2)
    }

    func testFoldsALongReplyUntilAsked() {
        let long = message([(1...40).map { "Paragraph \($0)" }.joined(separator: "\n\n")])
        XCTAssertLessThan(height(long), 300)
        let state = ChatPresentationState()
        state.values[.init(id: long.id, field: "receiptExpanded")] = true
        XCTAssertGreaterThan(height(long, state: state), 800)
    }

    func testKeepsEarlierRepliesBehindADisclosure() {
        let two = message(["First answer.\n\nMore of it.", "Second answer."], covers: 2)
        let state = ChatPresentationState()
        state.values[.init(id: two.id, field: "receiptEarlier")] = true
        XCTAssertGreaterThan(height(two, state: state), height(two) + 40)
    }

    func testReceiptsRecycleApartFromUserBubbles() {
        func bucket(_ block: UserTextBlock) -> String {
            TranscriptRow.message(.block(.userText(block)), isStreaming: false)
                .reuseIdentifier(markdownCache: MarkdownRenderCache())
        }
        XCTAssertEqual(bucket(message(["Done."])), "receipt")
        XCTAssertEqual(bucket(message(["Done."], sentFrom: "webapp")), "user")
    }

    func testCaptureReceipts() async throws {
        let path = ProcessInfo.processInfo.environment["HAPI_RECEIPT_CAPTURE"]
        try XCTSkipIf(path == nil, "Opt in with TEST_RUNNER_HAPI_RECEIPT_CAPTURE=/tmp/…")
        let directory = URL(fileURLWithPath: try XCTUnwrap(path), isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let long = (1...12).map { "\($0). 同一轮里插入的消息各自发一条回执，所以会**重复**。" }.joined(separator: "\n\n")
        func text(_ name: String, _ outcome: String, _ replies: [String] = []) -> String {
            (["[hapi receipt] Worker \"[\(name)](/sessions/peer)\" \(outcome)"] + replies.map { ">>>>>\n\($0)\n>>>>>" })
                .joined(separator: "\n\n")
        }
        let cards = try [
            text("修复解析器", "finished its turn. Quoted below.",
                 ["修好了，`bun run test:web` 全部通过。\n\n- 改了 `src/parser.ts:12`\n- 补了一个测试"]),
            text("codex worker: investigate why receipts repeat", "finished its turn. This covers 3 messages you sent it.",
                 ["先看了一遍。", long]),
            text("数据导入", "ended before finishing (it stopped before replying)."),
        ].map { try XCTUnwrap(SessionReceipt(message: $0), $0) }
        for (name, theme) in [("light", HapiTheme.light), ("dark", .dark), ("oled", .oled)] {
            let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
            // Clear of the status bar, whose edge effect blurs text views under it.
            let host = UIHostingController(rootView: VStack(spacing: 16) {
                ForEach(cards, id: \.childName) { SessionReceiptBlockView(id: $0.childName, receipt: $0) }
                Spacer(minLength: 0)
            }
            .padding(12)
            .padding(.top, 60)
            .frame(width: 390, height: 844)
            .background(theme.background)
            .hapiTypography()
            .hapiTheme(theme)
            .environment(\.colorScheme, theme.isDark ? .dark : .light)
            .ignoresSafeArea())
            window.rootViewController = host
            window.makeKeyAndVisible()
            defer { window.isHidden = true }
            try await Task.sleep(for: .milliseconds(400))
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
                host.view.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("receipts-\(name).png"))
        }
    }
}
