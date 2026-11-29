import HapiProtocol
import Testing

@Suite("Child history timing")
struct ChildHistoryTimingTests {
    @Test(arguments: [false, true])
    func preservesUnknownFinish(finishFirst: Bool) {
        func event(_ id: String, history: Bool) -> NormalizedMessage {
            var object: [String: JSONValue] = ["type": .string("agent-run-update"), "agentId": .string("child"),
                "cardId": .string("codex-agent:child"), "agentTurnId": .string("a"), "status": .string("completed"), "startedAt": .number(1_000)]
            if history { object["completedAt"] = .null }
            return NormalizedMessage(id: id, createdAt: 86_400_000, content: .event(AgentEvent(object: object)))
        }
        var messages = [event("snapshot", history: true), event("queued-finish", history: false)]
        if finishFirst { messages.reverse() }
        let tool = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }.first?.tool
        #expect(tool?.state == .completed)
        #expect(tool?.startedAt == 1_000)
        #expect(tool?.completedAt == nil)
    }

    @Test(arguments: [false, true], [false, true])
    func preservesUnknownActiveStart(startFirst: Bool, nativeStart: Bool) {
        func event(_ id: String, _ fields: [String: JSONValue]) -> NormalizedMessage {
            let object: [String: JSONValue] = ["type": .string("agent-run-update"), "agentId": .string("child"),
                "cardId": .string("codex-agent:child"), "agentTurnId": .string("a"), "status": .string("running")]
            return NormalizedMessage(id: id, createdAt: 86_400_000,
                content: .event(AgentEvent(object: object.merging(fields) { _, new in new })))
        }
        var messages = [event("snapshot", ["startedAt": .null]), event("queued-start", nativeStart ? ["startedAt": .number(1_000)] : [:])]
        if startFirst { messages.reverse() }
        var tool = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }.first?.tool
        #expect(tool?.state == .running)
        #expect(tool?.startedAt == (nativeStart ? 1_000 : nil))
        messages.append(event("native-finish", ["status": .string("completed"), "startedAt": .number(1_000), "completedAt": .number(2_000)]))
        tool = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }.first?.tool
        #expect(tool?.state == .completed)
        #expect(tool?.startedAt == 1_000)
        #expect(tool?.completedAt == 2_000)
    }

    @Test(arguments: ["running", "completed", "failed"], ["agent-run-start", "agent-run-update"])
    func ignoresQueuedParentStatus(status: String, type: String) {
        func event(_ id: String, _ fields: [String: JSONValue]) -> NormalizedMessage {
            let object: [String: JSONValue] = ["type": .string("agent-run-update"), "agentId": .string("grandchild"),
                "cardId": .string("codex-agent:grandchild")]
            return NormalizedMessage(id: id, createdAt: 86_400_000,
                content: .event(AgentEvent(object: object.merging(fields) { _, new in new })))
        }
        let messages = [event("child-history", ["agentTurnId": .string("a"), "status": .string(status), "startedAt": .null, "completedAt": .null]),
            event("queued-parent", ["type": .string(type), "cardId": .string("spawn-card"),
                "status": .string(status == "running" ? "completed" : "running"), "summary": .string("Original task")])]
        let cards = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }
        #expect(cards.count == 1)
        #expect(cards.first?.tool.state.rawValue == (status == "failed" ? "error" : status))
    }

    @Test(arguments: ["completed", "failed"])
    func retainsRecoveryAcrossQueuedUpdates(status: String) {
        func event(_ id: String, _ fields: [String: JSONValue]) -> NormalizedMessage {
            let object: [String: JSONValue] = ["type": .string("agent-run-update"), "agentId": .string("child"),
                "cardId": .string("codex-agent:child"), "agentTurnId": .string("a")]
            return NormalizedMessage(id: id, createdAt: 86_400_000,
                content: .event(AgentEvent(object: object.merging(fields) { _, new in new })))
        }
        var messages = [event("snapshot", ["status": .string(status), "startedAt": .null, "completedAt": .number(2_000)])]
        for next in [event("queued-start", ["status": .string("running"), "startedAt": .number(1_000), "completedAt": .null]), event("queued-finish", ["status": .string(status)])] {
            messages.append(next)
            let cards = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }
            #expect(cards.count == 1)
            #expect(cards.first?.tool.state == (status == "failed" ? .error : .completed))
            #expect(cards.first?.tool.startedAt == 1_000)
            #expect(cards.first?.tool.completedAt == 2_000)
        }
    }

    @Test(arguments: [false, true], [false, true])
    func preservesKnownFinish(knownFinish: Bool, sameTurn: Bool) {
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
            messages.append(event("live", 2_000, ["type": .string("agent-run-update"), "status": .string("completed"),
                "agentTurnId": .string("turn-a"), "startedAt": .number(1_000), "completedAt": .number(2_000)]))
        }
        messages.append(event("history", 86_401_000, [
            "type": .string("agent-run-update"), "status": .string(sameTurn ? "completed" : "failed"), "completedAt": .null,
            "agentTurnId": .string(sameTurn ? "turn-a" : "turn-b")
        ]))
        let card = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }.first
        #expect(card != nil)
        #expect(card?.tool.state == (sameTurn ? .completed : .error))
        #expect(card?.tool.completedAt == (knownFinish && sameTurn ? 2_000 : nil))
    }

    @Test(arguments: ["running", "completed", "failed"], [false, true])
    func recoversLatestTurn(status: String, knownStart: Bool) {
        func event(_ id: String, _ fields: [String: JSONValue]) -> NormalizedMessage {
            let object = ["agentId": JSONValue.string("child"), "cardId": .string("codex-agent:child")]
                .merging(fields) { _, new in new }
            return NormalizedMessage(id: id, createdAt: 86_400_000, content: .event(AgentEvent(object: object)))
        }
        let trace: [String: JSONValue] = ["type": .string("agent-run-trace"),
            "message": .object(["type": .string("message"), "message": .string("New output")])]
        let messages = [
            event("old", ["type": .string("agent-run-update"), "agentTurnId": .string("a"),
                "status": .string("completed"), "startedAt": .number(1_000), "completedAt": .number(2_000)]),
            event("trace", trace),
            event("recovery", ["type": .string("agent-run-update"), "agentTurnId": .string("b"),
                "status": .string(status), "startedAt": knownStart ? .number(10_000) : .null,
                "completedAt": status == "running" ? .null : .number(11_000)]),
            event("parent", ["type": .string("agent-run-update"), "cardId": .string("spawn-card"),
                "turn_id": .string("parent"), "status": .string(status), "startedAt": .number(1),
                "completedAt": .number(86_500_000)]),
            event("late-trace", trace)
        ]
        let cards = reduceChatBlocks(messages, agentState: nil).blocks.compactMap { $0.asToolCall }
        #expect(cards.count == 1)
        let tool = cards.first?.tool
        #expect(tool?.state.rawValue == (status == "failed" ? "error" : status))
        #expect(tool?.startedAt == (knownStart ? 10_000 : nil))
        #expect(tool?.completedAt == (status == "running" ? nil : 11_000))
    }
}
