import Foundation
import HapiClient
import Testing

private final class ScriptedWebSocketConnection: TerminalWebSocketConnection, @unchecked Sendable {
    private let lock = NSLock()
    private var inboundQueue: [Result<String, Error>]
    private var waiters: [CheckedContinuation<String, Error>] = []
    private var _sentFrames: [String] = []
    private var isClosed = false

    init(inbound: [Result<String, Error>] = []) {
        self.inboundQueue = inbound
    }

    var sentFrames: [String] {
        lock.withLock { _sentFrames }
    }

    func push(_ frame: String) {
        let waiter: CheckedContinuation<String, Error>? = lock.withLock {
            if !waiters.isEmpty {
                return waiters.removeFirst()
            }
            inboundQueue.append(.success(frame))
            return nil
        }
        waiter?.resume(returning: frame)
    }

    func fail(_ error: Error) {
        let waiter: CheckedContinuation<String, Error>? = lock.withLock {
            if !waiters.isEmpty {
                return waiters.removeFirst()
            }
            inboundQueue.append(.failure(error))
            return nil
        }
        waiter?.resume(throwing: error)
    }

    func send(text: String) async throws {
        lock.withLock {
            _sentFrames.append(text)
        }
    }

    func receive() async throws -> String {
        try await withCheckedThrowingContinuation { cont in
            let immediate: Result<String, Error>? = lock.withLock {
                if !inboundQueue.isEmpty {
                    return inboundQueue.removeFirst()
                }
                if isClosed {
                    return .failure(CancellationError())
                }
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

private final class ScriptedWebSocketTransport: TerminalWebSocketTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var connections: [ScriptedWebSocketConnection]
    private var _connectedURLs: [URL] = []

    init(connections: [ScriptedWebSocketConnection]) {
        self.connections = connections
    }

    var connectedURLs: [URL] {
        lock.withLock { _connectedURLs }
    }

    func connect(url: URL) async throws -> any TerminalWebSocketConnection {
        lock.withLock {
            _connectedURLs.append(url)
            return connections.isEmpty ? ScriptedWebSocketConnection() : connections.removeFirst()
        }
    }
}

private actor RefreshRecorder {
    private(set) var calls: [String?] = []
    func record(_ rejectedToken: String?) -> String {
        calls.append(rejectedToken)
        return rejectedToken == nil ? "jwt-stale" : "jwt-fresh"
    }
}

@Suite("TerminalSocketClient")
struct TerminalSocketClientTests {
    @Test func handshakesPongsAndDeliversShellAndAgentEvents() async throws {
        let conn = ScriptedWebSocketConnection()
        let transport = ScriptedWebSocketTransport(connections: [conn])
        let client = TerminalSocketClient(
            configuration: .init(
                baseURL: URL(string: "https://hub.example.com")!,
                tokenProvider: { _ in "jwt-ok" },
                reconnectInitialDelayMs: 50,
                reconnectMaxDelayMs: 100
            ),
            transport: transport
        )

        let stream = await client.start()
        var iterator = stream.makeAsyncIterator()

        #expect(await iterator.next() == .stateChanged(.connecting))

        // Queue command before handshake completes — must flush right after namespaceConnected.
        await client.createShell(sessionId: "s1", terminalId: "t1", cols: 80, rows: 24)

        conn.push(#"0{"sid":"eio-1","pingInterval":25000,"pingTimeout":20000}"#)
        conn.push(#"40/terminal,{"sid":"sio-1"}"#)
        #expect(await iterator.next() == .stateChanged(.connected))

        // Heartbeat ping -> client replies pong "3".
        conn.push("2")
        conn.push(#"42/terminal,["terminal:ready",{"terminalId":"t1"}]"#)
        #expect(await iterator.next() == .shellReady(terminalId: "t1"))

        conn.push(#"42/terminal,["terminal:output",{"terminalId":"t1","data":"$ ls\r\n"}]"#)
        #expect(await iterator.next() == .shellOutput(terminalId: "t1", data: "$ ls\r\n"))

        conn.push(#"42/terminal,["agent-terminal:output",{"sessionId":"s1","terminalId":"agent","data":"hi"}]"#)
        #expect(await iterator.next() == .agentOutput(sessionId: "s1", data: "hi"))

        conn.push(#"42/terminal,["terminal:exit",{"terminalId":"t1","code":0,"signal":null}]"#)
        #expect(await iterator.next() == .shellExit(terminalId: "t1", code: 0, signal: nil))

        await client.writeShell(terminalId: "t1", data: "pwd\r")
        await client.stop()

        let sent = conn.sentFrames
        #expect(sent.contains(#"40/terminal,{"token":"jwt-ok"}"#))
        #expect(sent.contains("3"))
        #expect(sent.contains(#"42/terminal,["terminal:create",{"cols":80,"rows":24,"sessionId":"s1","terminalId":"t1"}]"#))
        #expect(sent.contains(#"42/terminal,["terminal:write",{"data":"pwd\r","terminalId":"t1"}]"#))
    }

    @Test func refreshesTokenOnceOnAuthConnectError() async throws {
        let firstConn = ScriptedWebSocketConnection()
        let secondConn = ScriptedWebSocketConnection()
        let transport = ScriptedWebSocketTransport(connections: [firstConn, secondConn])
        let recorder = RefreshRecorder()

        let client = TerminalSocketClient(
            configuration: .init(
                baseURL: URL(string: "https://hub.example.com")!,
                tokenProvider: { rejectedToken in
                    await recorder.record(rejectedToken)
                },
                reconnectInitialDelayMs: 50,
                reconnectMaxDelayMs: 100
            ),
            transport: transport
        )

        let stream = await client.start()
        var iterator = stream.makeAsyncIterator()
        #expect(await iterator.next() == .stateChanged(.connecting))

        firstConn.push(#"0{"sid":"e1","pingInterval":25000,"pingTimeout":20000}"#)
        firstConn.push(#"44/terminal,{"message":"Invalid token"}"#)

        secondConn.push(#"0{"sid":"e2","pingInterval":25000,"pingTimeout":20000}"#)
        secondConn.push(#"40/terminal,{"sid":"s2"}"#)
        #expect(await iterator.next() == .stateChanged(.connected))

        await client.stop()

        // The retry names the rejected JWT so the provider refreshes past it.
        #expect(await recorder.calls == [nil, "jwt-stale"])
        #expect(firstConn.sentFrames.contains(#"40/terminal,{"token":"jwt-stale"}"#))
        #expect(secondConn.sentFrames.contains(#"40/terminal,{"token":"jwt-fresh"}"#))
    }
}
