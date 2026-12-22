import Foundation
import HapiClient
import Testing

@Suite("TerminalSocketCodec")
struct TerminalSocketCodecTests {
    @Test func buildsWebSocketURLForHTTPAndHTTPSHubs() throws {
        let https = try #require(TerminalSocketCodec.webSocketURL(from: URL(string: "https://hub.example.com:8443/ignored")!))
        #expect(https.absoluteString == "wss://hub.example.com:8443/socket.io/?EIO=4&transport=websocket")

        let http = try #require(TerminalSocketCodec.webSocketURL(from: URL(string: "http://127.0.0.1:3006")!))
        #expect(http.absoluteString == "ws://127.0.0.1:3006/socket.io/?EIO=4&transport=websocket")

        #expect(TerminalSocketCodec.webSocketURL(from: URL(string: "ftp://hub.example.com")!) == nil)
    }

    @Test func encodesConnectAndNamespaceEvents() throws {
        let connect = try TerminalSocketCodec.encodeConnect(token: "jwt-123")
        #expect(connect == #"40/terminal,{"token":"jwt-123"}"#)

        struct Create: Encodable { let cols: Int; let rows: Int; let sessionId: String; let terminalId: String }
        let frame = try TerminalSocketCodec.encodeEvent(
            "terminal:create",
            payload: Create(cols: 80, rows: 24, sessionId: "s1", terminalId: "t1")
        )
        #expect(frame == #"42/terminal,["terminal:create",{"cols":80,"rows":24,"sessionId":"s1","terminalId":"t1"}]"#)
    }

    @Test func decodesEngineIOAndSocketIOFrames() throws {
        let open = TerminalSocketCodec.decode(#"0{"sid":"abc","upgrades":[],"pingInterval":25000,"pingTimeout":20000}"#)
        #expect(open == .engineOpen(.init(sid: "abc", pingIntervalMs: 25_000, pingTimeoutMs: 20_000)))
        #expect(TerminalSocketCodec.decode("2") == .enginePing)
        #expect(TerminalSocketCodec.decode("3") == .enginePong)
        #expect(TerminalSocketCodec.decode("1") == .engineClose)
        #expect(TerminalSocketCodec.decode("6") == .engineNoop)

        #expect(TerminalSocketCodec.decode(#"40/terminal,{"sid":"ns-1"}"#) == .namespaceConnected(sid: "ns-1"))
        #expect(TerminalSocketCodec.decode("41/terminal,") == .namespaceDisconnected)
        #expect(TerminalSocketCodec.decode(#"44/terminal,{"message":"Invalid token"}"#) == .namespaceConnectError(message: "Invalid token"))

        // Other namespaces are ignored cleanly.
        #expect(TerminalSocketCodec.decode(#"40/cli,{"sid":"x"}"#) == .ignored)
        #expect(TerminalSocketCodec.decode(#"42["root-event",{}]"#) == .ignored)

        // Events on /terminal (with or without ack id).
        guard case .event(let name, let payloadData) = TerminalSocketCodec.decode(
            #"42/terminal,17["terminal:output",{"terminalId":"t1","data":"hello\r\n"}]"#
        ) else {
            Issue.record("expected event frame")
            return
        }
        #expect(name == "terminal:output")
        let decoded = try JSONSerialization.jsonObject(with: payloadData) as? [String: String]
        #expect(decoded?["terminalId"] == "t1")
        #expect(decoded?["data"] == "hello\r\n")
    }
}
