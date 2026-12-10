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

    func testTerminalModelResizesRetainedShellWhenSwitchingBackFromAgentAfterGridChange() async throws {
        let conn = ScriptedTerminalConnection()
        let transport = ScriptedTerminalTransport(connections: [conn])

        let hub = try XCTUnwrap(HubSession(
            hubUrl: "https://hub.example.com",
            credentialStore: InMemoryCredentialStore(),
            performer: StubHTTP()
        ))
        defer { hub.shutdown() }

        let terminalId = hub.shellTerminalId(for: "sess-resize")
        let model = TerminalModel(
            hub: hub,
            sessionId: "sess-resize",
            canViewAgentTerminal: true,
            canOpenShellTerminal: true,
            initialMode: .shell,
            makeSocketClient: {
                TerminalSocketClient(
                    configuration: .init(
                        baseURL: hub.baseURL,
                        tokenProvider: { _ in "jwt-ok" },
                        reconnectInitialDelayMs: 50,
                        reconnectMaxDelayMs: 100
                    ),
                    transport: transport
                )
            }
        )
        defer { model.stop() }

        model.start()
        conn.push(#"0{"sid":"e1","pingInterval":25000,"pingTimeout":20000}"#)
        conn.push(#"40/terminal,{"sid":"s1"}"#)
        try await waitUntil { conn.sentFrames.contains { $0.contains("terminal:create") } }
        conn.push(#"42/terminal,["terminal:ready",{"terminalId":"\#(terminalId)"}]"#)

        // Switch to Agent, resize the grid (e.g. rotation or font zoom), wait for agent-terminal:resize.
        model.selectMode(.agent)
        model.handleGridSizeChange(cols: 120, rows: 40)
        try await waitUntil {
            conn.sentFrames.contains { $0.contains("\"agent-terminal:resize\"") && $0.contains("\"cols\":120") }
        }
        XCTAssertFalse(conn.sentFrames.contains { $0.contains("\"terminal:resize\"") })

        // Switch back to Shell on the same connection: must emit terminal:resize with current dims
        // without recreating the shell.
        model.selectMode(.shell)
        try await waitUntil { conn.sentFrames.contains { $0.contains("\"terminal:resize\"") } }
        XCTAssertEqual(conn.sentFrames.filter { $0.contains("\"terminal:create\"") }.count, 1)

        let resizeFrame = try XCTUnwrap(conn.sentFrames.last { $0.contains("\"terminal:resize\"") })
        let jsonPrefix = "42/terminal,"
        XCTAssertTrue(resizeFrame.hasPrefix(jsonPrefix))
        let payloadData = try XCTUnwrap(String(resizeFrame.dropFirst(jsonPrefix.count)).data(using: .utf8))
        let decoded = try XCTUnwrap(try JSONSerialization.jsonObject(with: payloadData) as? [Any])
        XCTAssertEqual(decoded.first as? String, "terminal:resize")
        let body = try XCTUnwrap(decoded.last as? [String: Any])
        XCTAssertEqual(body["terminalId"] as? String, terminalId)
        XCTAssertEqual(body["cols"] as? Int, 120)
        XCTAssertEqual(body["rows"] as? Int, 40)
    }

    func testTerminalModelResetsShellEmulatorBeforeReplayOnReconnectButPreservesSameConnectionSwitch() async throws {
        let firstConn = ScriptedTerminalConnection()
        let secondConn = ScriptedTerminalConnection()
        let thirdConn = ScriptedTerminalConnection()
        let transport = ScriptedTerminalTransport(connections: [firstConn, secondConn, thirdConn])

        let hub = try XCTUnwrap(HubSession(
            hubUrl: "https://hub.example.com",
            credentialStore: InMemoryCredentialStore(),
            performer: StubHTTP()
        ))
        defer { hub.shutdown() }

        let terminalId = hub.shellTerminalId(for: "sess-shell")
        let model = TerminalModel(
            hub: hub,
            sessionId: "sess-shell",
            canViewAgentTerminal: true,
            canOpenShellTerminal: true,
            initialMode: .shell,
            makeSocketClient: {
                TerminalSocketClient(
                    configuration: .init(
                        baseURL: hub.baseURL,
                        tokenProvider: { _ in "jwt-ok" },
                        reconnectInitialDelayMs: 50,
                        reconnectMaxDelayMs: 100
                    ),
                    transport: transport
                )
            }
        )
        defer { model.stop() }

        model.start()
        firstConn.push(#"0{"sid":"e1","pingInterval":25000,"pingTimeout":20000}"#)
        firstConn.push(#"40/terminal,{"sid":"s1"}"#)
        try await waitUntil { firstConn.sentFrames.contains { $0.contains("terminal:create") } }

        firstConn.push(#"42/terminal,["terminal:ready",{"terminalId":"\#(terminalId)"}]"#)
        firstConn.push(#"42/terminal,["terminal:output",{"terminalId":"\#(terminalId)","data":"$ pwd\r\n/tmp/repo\r\n"}]"#)
        try await waitUntil { model.visibleScreenText().contains("/tmp/repo") }

        // Switching to agent and back on the SAME socket must keep shell output and NOT re-create.
        model.selectMode(.agent)
        model.selectMode(.shell)
        XCTAssertEqual(model.visibleScreenText().components(separatedBy: "/tmp/repo").count - 1, 1)
        XCTAssertEqual(firstConn.sentFrames.filter { $0.contains("terminal:create") }.count, 1)

        // Socket drops and TerminalSocketClient auto-reconnects on a new socket;
        // Hub replays the full buffer on terminal:create.
        firstConn.fail(URLError(.networkConnectionLost))
        secondConn.push(#"0{"sid":"e2","pingInterval":25000,"pingTimeout":20000}"#)
        secondConn.push(#"40/terminal,{"sid":"s2"}"#)
        try await waitUntil { secondConn.sentFrames.contains { $0.contains("terminal:create") } }

        secondConn.push(#"42/terminal,["terminal:output",{"terminalId":"\#(terminalId)","data":"$ pwd\r\n/tmp/repo\r\n$ ls\r\n"}]"#)
        try await waitUntil { model.visibleScreenText().contains("$ ls") }

        let afterAutoReconnect = model.visibleScreenText()
        XCTAssertEqual(afterAutoReconnect.components(separatedBy: "/tmp/repo").count - 1, 1)
        XCTAssertEqual(afterAutoReconnect.components(separatedBy: "$ pwd").count - 1, 1)

        // Explicit reconnect() (e.g. long background) must likewise reset before replay.
        model.reconnect()
        thirdConn.push(#"0{"sid":"e3","pingInterval":25000,"pingTimeout":20000}"#)
        thirdConn.push(#"40/terminal,{"sid":"s3"}"#)
        try await waitUntil { thirdConn.sentFrames.contains { $0.contains("terminal:create") } }

        thirdConn.push(#"42/terminal,["terminal:output",{"terminalId":"\#(terminalId)","data":"$ pwd\r\n/tmp/repo\r\n$ ls\r\n$ whoami\r\n"}]"#)
        try await waitUntil { model.visibleScreenText().contains("$ whoami") }

        let afterExplicitReconnect = model.visibleScreenText()
        XCTAssertEqual(afterExplicitReconnect.components(separatedBy: "/tmp/repo").count - 1, 1)
        XCTAssertEqual(afterExplicitReconnect.components(separatedBy: "$ ls").count - 1, 1)
        XCTAssertEqual(afterExplicitReconnect.components(separatedBy: "$ whoami").count - 1, 1)
    }

    private func waitUntil(timeoutSeconds: TimeInterval = 3.0, condition: @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while !condition() {
            if Date() >= deadline {
                XCTFail("Timed out waiting for condition")
                return
            }
            try await Task.sleep(for: .milliseconds(20))
        }
    }
}

private final class ScriptedTerminalConnection: TerminalWebSocketConnection, @unchecked Sendable {
    private let lock = NSLock()
    private var inboundQueue: [Result<String, Error>] = []
    private var waiters: [CheckedContinuation<String, Error>] = []
    private var _sentFrames: [String] = []
    private var isClosed = false

    var sentFrames: [String] {
        lock.withLock { _sentFrames }
    }

    func push(_ frame: String) {
        let waiter: CheckedContinuation<String, Error>? = lock.withLock {
            if !waiters.isEmpty { return waiters.removeFirst() }
            inboundQueue.append(.success(frame))
            return nil
        }
        waiter?.resume(returning: frame)
    }

    func fail(_ error: Error) {
        let waiter: CheckedContinuation<String, Error>? = lock.withLock {
            if !waiters.isEmpty { return waiters.removeFirst() }
            inboundQueue.append(.failure(error))
            return nil
        }
        waiter?.resume(throwing: error)
    }

    func send(text: String) async throws {
        lock.withLock { _sentFrames.append(text) }
    }

    func receive() async throws -> String {
        try await withCheckedThrowingContinuation { cont in
            let immediate: Result<String, Error>? = lock.withLock {
                if !inboundQueue.isEmpty { return inboundQueue.removeFirst() }
                if isClosed { return .failure(CancellationError()) }
                waiters.append(cont)
                return nil
            }
            if let immediate {
                cont.resume(with: immediate)
            }
        }
    }

    func close() {
        let pending: [CheckedContinuation<String, Error>] = lock.withLock {
            isClosed = true
            let all = waiters
            waiters.removeAll()
            return all
        }
        for waiter in pending {
            waiter.resume(throwing: CancellationError())
        }
    }
}

private final class ScriptedTerminalTransport: TerminalWebSocketTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var connections: [ScriptedTerminalConnection]

    init(connections: [ScriptedTerminalConnection]) {
        self.connections = connections
    }

    func connect(url: URL) async throws -> any TerminalWebSocketConnection {
        lock.withLock {
            connections.isEmpty ? ScriptedTerminalConnection() : connections.removeFirst()
        }
    }
}
