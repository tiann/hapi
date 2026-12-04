import HapiClient
import HapiProtocol
import HapiUI
import UIKit
import XCTest
@testable import Hapi

@MainActor
final class TerminalViewTests: XCTestCase {
    private actor StubHTTP: HTTPPerforming {
        func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let url = try XCTUnwrap(request.url)
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil))
            return (Data("{}".utf8), response)
        }
    }

    func testCoreTextCanvasRendersColorsBoxDrawingAndCJKAcrossThemes() {
        let emulator = TerminalEmulator(cols: 60, rows: 16)
        emulator.feed(
            "\u{1b}[1;38;2;97;175;239m╭────────────────────────╮\r\n" +
            "│ \u{1b}[32mHAPI\u{1b}[0m 中文终端 \u{1b}[7mREADY\u{1b}[27m    │\r\n" +
            "╰────────────────────────╯\u{1b}[0m\r\n" +
            "\u{1b}[4;33m█▀▄░▒▓\u{1b}[0m \u{1b}[38;5;208m256-color\u{1b}[0m\r\n"
        )

        for variant in [HapiTheme.Variant.light, .dark, .oled] {
            let palette = TerminalPalette.forTheme(variant)
            let view = CoreTextTerminalCanvasView(emulator: emulator, palette: palette, fontSize: 13)
            view.frame = CGRect(x: 0, y: 0, width: 390, height: 320)
            view.layoutIfNeeded()

            let renderer = UIGraphicsImageRenderer(bounds: view.bounds)
            let image = renderer.image { ctx in
                view.draw(view.bounds)
                _ = ctx
            }
            XCTAssertEqual(Int(image.size.width), 390)
            XCTAssertEqual(Int(image.size.height), 320)
            XCTAssertNotNil(image.cgImage)
        }
    }

    func testCoreTextCanvasReportsGridSizeAndForwardsUIKeyInput() {
        let emulator = TerminalEmulator(cols: 40, rows: 12)
        let view = CoreTextTerminalCanvasView(emulator: emulator, palette: .forTheme(.dark), fontSize: 13)

        var reportedGrids: [(Int, Int)] = []
        view.onGridSizeChange = { cols, rows in
            reportedGrids.append((cols, rows))
        }
        var sentInputs: [String] = []
        view.onInput = { text in
            sentInputs.append(text)
        }

        view.frame = CGRect(x: 0, y: 0, width: 390, height: 400)
        view.layoutSubviews()
        let phoneGrid = reportedGrids.last
        XCTAssertNotNil(phoneGrid)

        view.frame = CGRect(x: 0, y: 0, width: 800, height: 700)
        view.layoutSubviews()
        let padGrid = reportedGrids.last
        XCTAssertNotNil(padGrid)
        if let p = phoneGrid, let i = padGrid {
            XCTAssertGreaterThan(i.0, p.0)
            XCTAssertGreaterThan(i.1, p.1)
        }

        view.insertText("ls -la")
        view.insertText("\n")
        view.deleteBackward()
        XCTAssertEqual(sentInputs, ["ls -la", "\r", "\u{7f}"])
    }

    func testCoreTextCanvasExposesVoiceOverAccessibilityRows() {
        let emulator = TerminalEmulator(cols: 40, rows: 8)
        emulator.feed("first line\r\nsecond line\r\nthird line")

        let view = CoreTextTerminalCanvasView(emulator: emulator, palette: .forTheme(.dark), fontSize: 13)
        view.frame = CGRect(x: 0, y: 0, width: 360, height: 240)
        view.layoutSubviews()
        view.syncWithEmulator()

        XCTAssertEqual(view.accessibilityElementCount(), 3)
        let first = view.accessibilityElement(at: 0) as? UIAccessibilityElement
        let second = view.accessibilityElement(at: 1) as? UIAccessibilityElement
        let third = view.accessibilityElement(at: 2) as? UIAccessibilityElement
        XCTAssertEqual(first?.accessibilityLabel, "first line")
        XCTAssertEqual(second?.accessibilityLabel, "second line")
        XCTAssertEqual(third?.accessibilityLabel, "third line")
    }

    func testHubSessionRetainsAndRotatesShellTerminalId() throws {
        let hub = try XCTUnwrap(HubSession(
            hubUrl: "https://hub.example.com",
            credentialStore: InMemoryCredentialStore(),
            performer: StubHTTP()
        ))
        defer { hub.shutdown() }

        let id1 = hub.shellTerminalId(for: "sess-a")
        let id2 = hub.shellTerminalId(for: "sess-a")
        let other = hub.shellTerminalId(for: "sess-b")
        XCTAssertEqual(id1, id2)
        XCTAssertNotEqual(id1, other)

        let rotated = hub.rotateShellTerminalId(for: "sess-a")
        XCTAssertNotEqual(rotated, id1)
        XCTAssertEqual(hub.shellTerminalId(for: "sess-a"), rotated)
    }

    func testChatModelTerminalCapabilityGatingMatchesHubRules() throws {
        let hub = try XCTUnwrap(HubSession(
            hubUrl: "https://hub.example.com",
            credentialStore: InMemoryCredentialStore(),
            performer: StubHTTP()
        ))
        defer { hub.shutdown() }

        let ptySession = Session(
            id: "sess-pty",
            namespace: "default",
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: SessionMetadata(
                path: "/tmp/repo",
                host: "mac",
                startingMode: .pty,
                capabilities: SessionCapabilities(terminal: true)
            ),
            metadataVersion: 1,
            agentState: nil,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0
        )
        let remoteNoTermSession = Session(
            id: "sess-no-term",
            namespace: "default",
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: SessionMetadata(
                path: "/tmp/repo",
                host: "mac",
                startingMode: .remote,
                capabilities: SessionCapabilities(terminal: false)
            ),
            metadataVersion: 1,
            agentState: nil,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0
        )
        let inactiveSession = Session(
            id: "sess-inactive",
            namespace: "default",
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: false,
            activeAt: 1,
            metadata: SessionMetadata(
                path: "/tmp/repo",
                host: "mac",
                startingMode: .pty,
                capabilities: SessionCapabilities(terminal: true)
            ),
            metadataVersion: 1,
            agentState: nil,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0
        )

        hub.sessionStore.applySessionEvent(.sessionAdded(namespace: "default", sessionId: ptySession.id, data: .session(ptySession)))
        hub.sessionStore.applySessionEvent(.sessionAdded(namespace: "default", sessionId: remoteNoTermSession.id, data: .session(remoteNoTermSession)))
        hub.sessionStore.applySessionEvent(.sessionAdded(namespace: "default", sessionId: inactiveSession.id, data: .session(inactiveSession)))

        let ptyModel = ChatModel(session: hub, sessionId: "sess-pty")
        XCTAssertTrue(ptyModel.canOpenShellTerminal)
        XCTAssertTrue(ptyModel.canViewAgentTerminal)
        XCTAssertTrue(ptyModel.canOpenTerminal)

        let noTermModel = ChatModel(session: hub, sessionId: "sess-no-term")
        XCTAssertFalse(noTermModel.canOpenShellTerminal)
        XCTAssertFalse(noTermModel.canViewAgentTerminal)
        XCTAssertFalse(noTermModel.canOpenTerminal)

        let inactiveModel = ChatModel(session: hub, sessionId: "sess-inactive")
        XCTAssertFalse(inactiveModel.canOpenShellTerminal)
        XCTAssertFalse(inactiveModel.canViewAgentTerminal)
        XCTAssertFalse(inactiveModel.canOpenTerminal)
    }
}
