import HapiProtocol
import Testing

@Suite("Child history timing")
struct ChildHistoryTimingTests {
    @Test(arguments: [false, true])
    func preservesKnownFinish(knownFinish: Bool) {
        func event(_ id: String, _ at: Int, _ fields: [String: JSONValue]) -> NormalizedMessage {
            var object = fields
            object["agentId"] = .string("child")
            object["cardId"] = .string("codex-agent:child")
            return NormalizedMessage(id: id, createdAt: at, content: .event(AgentEvent(object: object)))
        }
        var messages = [event("trace", 1_000, [
            "type": .string("agent-run-trace"),
            "message": .object(["type": .string("message"), "message": .string("Done")])
        ])]
        if knownFinish {
            messages.append(event("live", 2_000, ["type": .string("agent-run-update"), "status": .string("completed")]))
        }
        messages.append(event("history", 86_401_000, [
            "type": .string("agent-run-update"), "status": .string("completed"), "completedAt": .null
        ]))
        let card = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }.first
        #expect(card != nil)
        #expect(card?.tool.state == .completed)
        #expect(card?.tool.completedAt == (knownFinish ? 2_000 : nil))
    }
}
