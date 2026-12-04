import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// MARK: - Wire payloads & public events

public enum TerminalConnectionState: Equatable, Sendable {
    case idle
    case connecting
    case connected
    case error(String)
}

public enum TerminalSocketEvent: Equatable, Sendable {
    case stateChanged(TerminalConnectionState)
    case shellReady(terminalId: String)
    case shellOutput(terminalId: String, data: String)
    case shellExit(terminalId: String, code: Int?, signal: String?)
    case shellError(terminalId: String, message: String)
    case agentOutput(sessionId: String, data: String)
}

// MARK: - Injectable WebSocket transport seam (pure Foundation, Linux-safe)

public protocol TerminalWebSocketConnection: Sendable {
    func send(text: String) async throws
    func receive() async throws -> String
    func close()
}

public protocol TerminalWebSocketTransport: Sendable {
    func connect(url: URL) async throws -> any TerminalWebSocketConnection
}

#if !os(Linux)
/// Production WebSocket transport over `URLSessionWebSocketTask`.
public final class URLSessionTerminalWebSocketTransport: TerminalWebSocketTransport, @unchecked Sendable {
    private let session: URLSession

    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.waitsForConnectivity = false
            self.session = URLSession(configuration: config)
        }
    }

    public func connect(url: URL) async throws -> any TerminalWebSocketConnection {
        var request = URLRequest(url: url)
        request.timeoutInterval = 20
        let task = session.webSocketTask(with: request)
        // Allow large bursty terminal repaints (TUI redraws / scrollback replays up to 4 MiB).
        task.maximumMessageSize = 4 * 1024 * 1024
        task.resume()
        return URLSessionTerminalWebSocketConnection(task: task)
    }
}

private final class URLSessionTerminalWebSocketConnection: TerminalWebSocketConnection, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(task: URLSessionWebSocketTask) {
        self.task = task
    }

    func send(text: String) async throws {
        try await task.send(.string(text))
    }

    func receive() async throws -> String {
        while true {
            let message = try await task.receive()
            switch message {
            case .string(let text):
                return text
            case .data(let data):
                if let text = String(data: data, encoding: .utf8) {
                    return text
                }
            @unknown default:
                continue
            }
        }
    }

    func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }
}
#endif

// MARK: - TerminalSocketClient

/// Engine.IO v4 / Socket.IO v4 client for Hub's `/terminal` namespace.
///
/// Supports both interactive user shell terminals (`terminal:*`) and live agent
/// PTY streams (`agent-terminal:*`), with automatic JWT refresh on auth errors,
/// Engine.IO ping/pong heartbeats, and bounded reconnect backoff.
public actor TerminalSocketClient {
    public struct Configuration: Sendable {
        public var baseURL: URL
        /// Returns a JWT (or nil if unavailable). `rejectedToken` is the token
        /// the hub just refused with an auth `connect_error`: the provider must
        /// refresh past it rather than hand back the same cached token.
        public var tokenProvider: @Sendable (_ rejectedToken: String?) async -> String?
        public var reconnectInitialDelayMs: Int
        public var reconnectMaxDelayMs: Int

        public init(
            baseURL: URL,
            tokenProvider: @escaping @Sendable (_ rejectedToken: String?) async -> String?,
            reconnectInitialDelayMs: Int = 1_000,
            reconnectMaxDelayMs: Int = 5_000
        ) {
            self.baseURL = baseURL
            self.tokenProvider = tokenProvider
            self.reconnectInitialDelayMs = reconnectInitialDelayMs
            self.reconnectMaxDelayMs = reconnectMaxDelayMs
        }
    }

    private let configuration: Configuration
    private let transport: any TerminalWebSocketTransport

    private var connection: (any TerminalWebSocketConnection)?
    private var runTask: Task<Void, Never>?
    private var watchdogTask: Task<Void, Never>?
    private var continuation: AsyncStream<TerminalSocketEvent>.Continuation?
    private var namespaceConnected = false
    private var stopped = false
    private var currentState: TerminalConnectionState = .idle
    private var pendingOutbound: [String] = []

    public init(configuration: Configuration, transport: any TerminalWebSocketTransport) {
        self.configuration = configuration
        self.transport = transport
    }

    #if !os(Linux)
    public init(configuration: Configuration) {
        self.configuration = configuration
        self.transport = URLSessionTerminalWebSocketTransport()
    }
    #endif

    /// Starts the connection loop and returns an event stream. Calling `start()`
    /// again tears down any previous connection first.
    public func start() -> AsyncStream<TerminalSocketEvent> {
        stopInternal(emitIdle: false)
        stopped = false
        let (stream, continuation) = AsyncStream<TerminalSocketEvent>.makeStream()
        self.continuation = continuation
        runTask = Task { [weak self] in
            await self?.runLoop()
        }
        return stream
    }

    /// Gracefully disconnects from `/terminal` and closes the event stream.
    public func stop() {
        stopInternal(emitIdle: true)
    }

    private func stopInternal(emitIdle: Bool) {
        stopped = true
        namespaceConnected = false
        pendingOutbound.removeAll()
        watchdogTask?.cancel()
        watchdogTask = nil
        runTask?.cancel()
        runTask = nil
        if let conn = connection {
            connection = nil
            Task {
                try? await conn.send(text: TerminalSocketCodec.disconnectFrame)
                conn.close()
            }
        }
        if emitIdle {
            emitState(.idle)
        }
        continuation?.finish()
        continuation = nil
    }

    // MARK: - Shell Terminal commands (`terminal:*`)

    public func createShell(sessionId: String, terminalId: String, cols: Int, rows: Int) async {
        struct Payload: Encodable {
            let sessionId: String
            let terminalId: String
            let cols: Int
            let rows: Int
        }
        await emitEvent(
            "terminal:create",
            payload: Payload(sessionId: sessionId, terminalId: terminalId, cols: cols, rows: rows)
        )
    }

    public func writeShell(terminalId: String, data: String) async {
        struct Payload: Encodable {
            let terminalId: String
            let data: String
        }
        await emitEvent("terminal:write", payload: Payload(terminalId: terminalId, data: data))
    }

    public func resizeShell(terminalId: String, cols: Int, rows: Int) async {
        struct Payload: Encodable {
            let terminalId: String
            let cols: Int
            let rows: Int
        }
        await emitEvent("terminal:resize", payload: Payload(terminalId: terminalId, cols: cols, rows: rows))
    }

    public func closeShell(terminalId: String) async {
        struct Payload: Encodable {
            let terminalId: String
        }
        await emitEvent("terminal:close", payload: Payload(terminalId: terminalId))
    }

    // MARK: - Agent Terminal commands (`agent-terminal:*`)

    public func subscribeAgent(sessionId: String) async {
        struct Payload: Encodable { let sessionId: String }
        await emitEvent("agent-terminal:subscribe", payload: Payload(sessionId: sessionId))
    }

    public func unsubscribeAgent(sessionId: String) async {
        struct Payload: Encodable { let sessionId: String }
        await emitEvent("agent-terminal:unsubscribe", payload: Payload(sessionId: sessionId))
    }

    public func resizeAgent(sessionId: String, cols: Int, rows: Int) async {
        struct Payload: Encodable {
            let sessionId: String
            let cols: Int
            let rows: Int
        }
        await emitEvent("agent-terminal:resize", payload: Payload(sessionId: sessionId, cols: cols, rows: rows))
    }

    public func sendAgentInput(sessionId: String, data: String) async {
        guard !data.isEmpty else { return }
        struct Payload: Encodable {
            let sessionId: String
            let data: String
        }
        await emitEvent("agent-terminal:input", payload: Payload(sessionId: sessionId, data: data))
    }

    private func emitEvent<P: Encodable>(_ event: String, payload: P) async {
        guard let frame = try? TerminalSocketCodec.encodeEvent(event, payload: payload) else { return }
        if namespaceConnected, let conn = connection {
            do {
                try await conn.send(text: frame)
            } catch {
                // The receive loop owns disconnect/reconnect transitions.
            }
        } else {
            // Buffer commands issued right around connect so initial create/subscribe
            // does not race the namespace handshake.
            if pendingOutbound.count >= 64 {
                pendingOutbound.removeFirst()
            }
            pendingOutbound.append(frame)
        }
    }

    // MARK: - Connection loop

    private func runLoop() async {
        guard let wsURL = TerminalSocketCodec.webSocketURL(from: configuration.baseURL) else {
            emitState(.error("Invalid hub URL"))
            return
        }

        var attempt = 0
        var rejectedToken: String?

        while !stopped && !Task.isCancelled {
            emitState(.connecting)

            guard let token = await configuration.tokenProvider(rejectedToken), !token.isEmpty else {
                emitState(.error("Missing terminal credentials."))
                attempt += 1
                await sleepBackoff(attempt: attempt)
                continue
            }
            let usedForceRefresh = rejectedToken != nil
            rejectedToken = nil

            let conn: any TerminalWebSocketConnection
            do {
                conn = try await transport.connect(url: wsURL)
            } catch {
                if stopped || Task.isCancelled { break }
                emitState(.error(error.localizedDescription))
                attempt += 1
                await sleepBackoff(attempt: attempt)
                continue
            }

            if stopped || Task.isCancelled {
                conn.close()
                break
            }
            connection = conn
            namespaceConnected = false

            var authRejected = false
            var pingDeadlineMs = 45_000
            var didConnectSuccessfully = false

            receiveLoop: while !stopped && !Task.isCancelled {
                let raw: String
                do {
                    raw = try await conn.receive()
                } catch {
                    if !stopped && !Task.isCancelled {
                        emitState(.error("Disconnected"))
                    }
                    break receiveLoop
                }

                let frame = TerminalSocketCodec.decode(raw)
                switch frame {
                case .engineOpen(let open):
                    pingDeadlineMs = max(10_000, open.pingIntervalMs + open.pingTimeoutMs + 5_000)
                    armWatchdog(timeoutMs: pingDeadlineMs, connection: conn)
                    do {
                        let connectFrame = try TerminalSocketCodec.encodeConnect(token: token)
                        try await conn.send(text: connectFrame)
                    } catch {
                        break receiveLoop
                    }

                case .enginePing:
                    armWatchdog(timeoutMs: pingDeadlineMs, connection: conn)
                    try? await conn.send(text: TerminalSocketCodec.pongFrame)

                case .engineClose:
                    break receiveLoop

                case .enginePong, .engineNoop, .ignored:
                    break

                case .namespaceConnected:
                    namespaceConnected = true
                    didConnectSuccessfully = true
                    attempt = 0
                    emitState(.connected)
                    await flushPendingOutbound(on: conn)

                case .namespaceDisconnected:
                    namespaceConnected = false
                    break receiveLoop

                case .namespaceConnectError(let message):
                    namespaceConnected = false
                    if !usedForceRefresh && Self.looksLikeAuthFailure(message) {
                        authRejected = true
                        rejectedToken = token
                    } else {
                        emitState(.error(message))
                    }
                    break receiveLoop

                case .event(let name, let payloadJSON):
                    handleServerEvent(name: name, payloadJSON: payloadJSON)
                }
            }

            watchdogTask?.cancel()
            watchdogTask = nil
            namespaceConnected = false
            if connection != nil {
                connection = nil
                conn.close()
            }

            if stopped || Task.isCancelled { break }
            if authRejected {
                // Retry immediately once with a freshly refreshed JWT.
                continue
            }
            if didConnectSuccessfully {
                attempt = 1
            } else {
                attempt += 1
            }
            await sleepBackoff(attempt: attempt)
        }
    }

    private func flushPendingOutbound(on conn: any TerminalWebSocketConnection) async {
        guard !pendingOutbound.isEmpty else { return }
        let queued = pendingOutbound
        pendingOutbound.removeAll()
        for frame in queued {
            try? await conn.send(text: frame)
        }
    }

    private func armWatchdog(timeoutMs: Int, connection conn: any TerminalWebSocketConnection) {
        watchdogTask?.cancel()
        watchdogTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(timeoutMs))
            guard !Task.isCancelled else { return }
            await self?.handleWatchdogTimeout(connection: conn)
        }
    }

    private func handleWatchdogTimeout(connection conn: any TerminalWebSocketConnection) {
        guard !stopped else { return }
        conn.close()
    }

    private func sleepBackoff(attempt: Int) async {
        let base = max(50, configuration.reconnectInitialDelayMs)
        let cap = max(base, configuration.reconnectMaxDelayMs)
        let shift = min(max(0, attempt - 1), 6)
        let delay = min(cap, base * (1 << shift))
        try? await Task.sleep(for: .milliseconds(delay))
    }

    private func emitState(_ next: TerminalConnectionState) {
        guard next != currentState else { return }
        currentState = next
        continuation?.yield(.stateChanged(next))
    }

    private static func looksLikeAuthFailure(_ message: String) -> Bool {
        let lower = message.lowercased()
        return lower.contains("token") || lower.contains("auth") || lower.contains("unauthorized")
    }

    private func handleServerEvent(name: String, payloadJSON: Data) {
        let decoder = JSONDecoder()
        switch name {
        case "terminal:ready":
            struct ReadyPayload: Decodable { let terminalId: String }
            if let p = try? decoder.decode(ReadyPayload.self, from: payloadJSON) {
                continuation?.yield(.shellReady(terminalId: p.terminalId))
            }

        case "terminal:output":
            struct OutputPayload: Decodable { let terminalId: String; let data: String }
            if let p = try? decoder.decode(OutputPayload.self, from: payloadJSON) {
                continuation?.yield(.shellOutput(terminalId: p.terminalId, data: p.data))
            }

        case "terminal:exit":
            struct ExitPayload: Decodable { let terminalId: String; let code: Int?; let signal: String? }
            if let p = try? decoder.decode(ExitPayload.self, from: payloadJSON) {
                continuation?.yield(.shellExit(terminalId: p.terminalId, code: p.code, signal: p.signal))
            }

        case "terminal:error":
            struct ErrorPayload: Decodable { let terminalId: String; let message: String }
            if let p = try? decoder.decode(ErrorPayload.self, from: payloadJSON) {
                continuation?.yield(.shellError(terminalId: p.terminalId, message: p.message))
            }

        case "agent-terminal:output":
            struct AgentOutputPayload: Decodable {
                let sessionId: String?
                let terminalId: String?
                let data: String
            }
            if let p = try? decoder.decode(AgentOutputPayload.self, from: payloadJSON) {
                if let terminalId = p.terminalId, terminalId != "agent" { return }
                continuation?.yield(.agentOutput(sessionId: p.sessionId ?? "", data: p.data))
            }

        default:
            break
        }
    }
}
