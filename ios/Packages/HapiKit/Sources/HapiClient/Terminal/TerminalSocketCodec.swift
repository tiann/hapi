import Foundation

/// Engine.IO v4 + Socket.IO v4 `/terminal` text-frame codec.
///
/// Mirrors `socket.io-parser@4.2.4` and `@socket.io/bun-engine` so `HapiClient`
/// talks directly to Hub's `/terminal` namespace over `URLSessionWebSocketTask`
/// (`ws(s)://<hub>/socket.io/?EIO=4&transport=websocket`) with zero external
/// dependencies.
public enum TerminalSocketCodec {
    public static let namespace = "/terminal"

    /// Builds `ws(s)://<hub>/socket.io/?EIO=4&transport=websocket` from an HTTP(S) hub origin.
    public static func webSocketURL(from baseURL: URL) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased() else {
            return nil
        }
        switch scheme {
        case "https", "wss":
            components.scheme = "wss"
        case "http", "ws":
            components.scheme = "ws"
        default:
            return nil
        }
        components.path = "/socket.io/"
        components.queryItems = [
            URLQueryItem(name: "EIO", value: "4"),
            URLQueryItem(name: "transport", value: "websocket"),
        ]
        components.fragment = nil
        return components.url
    }

    // MARK: - Outbound frames

    /// Engine.IO pong (`3`).
    public static let pongFrame = "3"

    /// Socket.IO CONNECT to `/terminal` with `{ "token": "<jwt>" }`.
    public static func encodeConnect(token: String) throws -> String {
        let payload = try encodeJSON(["token": token])
        return "40\(namespace),\(payload)"
    }

    /// Socket.IO DISCONNECT from `/terminal`.
    public static let disconnectFrame = "41\(namespace),"

    /// Socket.IO EVENT on `/terminal`: `42/terminal,["<event>",<json>]`.
    public static func encodeEvent<Payload: Encodable>(_ event: String, payload: Payload) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let payloadData = try encoder.encode(payload)
        let eventData = try encoder.encode(event)
        guard let eventJSON = String(data: eventData, encoding: .utf8),
              let payloadJSON = String(data: payloadData, encoding: .utf8) else {
            throw TerminalSocketCodecError.encodingFailed
        }
        return "42\(namespace),[\(eventJSON),\(payloadJSON)]"
    }

    private static func encodeJSON<T: Encodable>(_ value: T) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(value)
        guard let text = String(data: data, encoding: .utf8) else {
            throw TerminalSocketCodecError.encodingFailed
        }
        return text
    }

    // MARK: - Inbound frames

    public struct EngineOpenPayload: Equatable, Sendable {
        public var sid: String
        public var pingIntervalMs: Int
        public var pingTimeoutMs: Int

        public init(sid: String, pingIntervalMs: Int = 25_000, pingTimeoutMs: Int = 20_000) {
            self.sid = sid
            self.pingIntervalMs = pingIntervalMs
            self.pingTimeoutMs = pingTimeoutMs
        }
    }

    public enum InboundFrame: Equatable, Sendable {
        case engineOpen(EngineOpenPayload)
        case engineClose
        case enginePing
        case enginePong
        case engineNoop
        case namespaceConnected(sid: String?)
        case namespaceDisconnected
        case namespaceConnectError(message: String)
        case event(name: String, payloadJSON: Data)
        case ignored
    }

    /// Decodes a single Engine.IO v4 text WebSocket frame.
    public static func decode(_ raw: String) -> InboundFrame {
        guard let first = raw.first else { return .ignored }
        let body = raw.dropFirst()
        switch first {
        case "0":
            return decodeEngineOpen(body)
        case "1":
            return .engineClose
        case "2":
            return .enginePing
        case "3":
            return .enginePong
        case "4":
            return decodeSocketIO(body)
        case "6":
            return .engineNoop
        default:
            return .ignored
        }
    }

    private static func decodeEngineOpen(_ body: Substring) -> InboundFrame {
        guard let data = body.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let sid = obj["sid"] as? String else {
            return .ignored
        }
        let pingInterval = (obj["pingInterval"] as? NSNumber)?.intValue ?? 25_000
        let pingTimeout = (obj["pingTimeout"] as? NSNumber)?.intValue ?? 20_000
        return .engineOpen(EngineOpenPayload(
            sid: sid,
            pingIntervalMs: pingInterval,
            pingTimeoutMs: pingTimeout
        ))
    }

    private static func decodeSocketIO(_ raw: Substring) -> InboundFrame {
        guard let typeChar = raw.first else { return .ignored }
        var rest = raw.dropFirst()

        // Binary packet attachment count (`<n>-`), unused by /terminal but skipped safely.
        if typeChar == "5" || typeChar == "6" {
            guard let dash = rest.firstIndex(of: "-") else { return .ignored }
            rest = rest[rest.index(after: dash)...]
        }

        // Namespace prefix (`/terminal,`).
        let nsp: Substring
        if rest.first == "/" {
            if let comma = rest.firstIndex(of: ",") {
                nsp = rest[..<comma]
                rest = rest[rest.index(after: comma)...]
            } else {
                nsp = rest
                rest = rest[rest.endIndex...]
            }
        } else {
            nsp = "/"
        }

        // Ignore packets targeting other namespaces.
        guard nsp == Substring(namespace) else {
            return .ignored
        }

        // Optional numeric ack id before JSON payload.
        while let ch = rest.first, ch >= "0", ch <= "9" {
            rest = rest.dropFirst()
        }

        switch typeChar {
        case "0": // CONNECT
            let sid: String?
            if let data = rest.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                sid = obj["sid"] as? String
            } else {
                sid = nil
            }
            return .namespaceConnected(sid: sid)

        case "1": // DISCONNECT
            return .namespaceDisconnected

        case "4": // CONNECT_ERROR
            var message = "Connection rejected"
            if let data = rest.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let msg = obj["message"] as? String, !msg.isEmpty {
                message = msg
            }
            return .namespaceConnectError(message: message)

        case "2": // EVENT: ["event-name", {...}]
            guard let data = rest.data(using: .utf8),
                  let array = try? JSONSerialization.jsonObject(with: data) as? [Any],
                  let name = array.first as? String else {
                return .ignored
            }
            let payloadObject: Any = array.count > 1 ? array[1] : [String: Any]()
            guard JSONSerialization.isValidJSONObject(payloadObject),
                  let payloadData = try? JSONSerialization.data(withJSONObject: payloadObject) else {
                return .ignored
            }
            return .event(name: name, payloadJSON: payloadData)

        default:
            return .ignored
        }
    }
}

public enum TerminalSocketCodecError: Error, Equatable, Sendable {
    case encodingFailed
}
