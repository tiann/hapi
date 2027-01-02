import XCTest
@testable import Hapi
@testable import HapiProtocol

final class TerminalCommandTests: XCTestCase {
    // Simulator timings are diagnostics, not a CI pass/fail threshold.
    @MainActor func testThreeThousandCharacterSummary() { logSummaryTime(length: 3_000) }
    @MainActor func testFiftyThousandCharacterSummary() { logSummaryTime(length: 50_000) }

    @MainActor private func logSummaryTime(length: Int) {
        let calls = (0..<5).map { index -> ChatToolCall in
            let suffix = "make check"
            let budget = length - suffix.count
            let steps = (0..<29).map { step in
                let prefix = "git diff --stat -- garden/\(index)/plot-\(step)/"
                let size = budget / 29 + (step < budget % 29 ? 1 : 0)
                return prefix + String(repeating: "x", count: size - prefix.count - 2) + "; "
            }
            let command = steps.joined() + suffix
            XCTAssertEqual(command.count, length)
            return ChatToolCall(id: "\(index)", name: "Bash", state: .completed,
                                input: .object(["command": .string(command)]), createdAt: 0)
        }
        func elapsed(_ tool: ChatToolCall) -> Double {
            let start = DispatchTime.now().uptimeNanoseconds
            let card = toolSummaryPresentation(tool, basePath: nil, width: .phone)
            let ms = Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000
            XCTAssertTrue(card.title.contains("make check"))
            return ms
        }
        let first = calls.map { elapsed($0) }.sorted()
        let redraw = (0..<11).map { _ in elapsed(calls[4]) }.sorted()
        print("TERMINAL_TIMING chars=\(length) steps=30 first_median_ms=\(first[2]) redraw_median_ms=\(redraw[5])")
    }

    func testWebTerminalCards() throws {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "terminal", withExtension: "json"))
        let cases = try JSONDecoder().decode([JSONValue].self, from: Data(contentsOf: url))
        for row in cases {
            let name = try XCTUnwrap(row[chatKey: "toolName"]?.chatString)
            var tool = ChatToolCall(id: "test", name: name, state: .completed, input: row[chatKey: "input"], createdAt: 0)
            tool.description = row[chatKey: "description"]?.chatString
            for width in TerminalWidth.allCases {
                let card = toolSummaryPresentation(tool, basePath: row[chatKey: "basePath"]?.chatString, width: width)
                let expected = try XCTUnwrap(row[chatKey: width.rawValue])
                let context = "\(width): \(String(describing: tool.input))"
                XCTAssertEqual(card.title, expected[chatKey: "title"]?.chatString, context)
                XCTAssertEqual(card.subtitle, expected[chatKey: "subtitle"]?.chatString, context)
                XCTAssertEqual(card.directory, expected[chatKey: "directory"]?.chatString, context)
            }
        }
    }

    func testManyStepsKeepLastCandidateAndOmissionCount() {
        let command = String(repeating: "ls; ", count: 100) + "git push; echo done"
        XCTAssertEqual(terminalLine(command, limit: TerminalWidth.row.title).text, "ls · git push +99")
    }

    func testLongPrefixKeepsFinalStepInGroupedRows() {
        let command = "echo " + String(repeating: "a", count: 50_000) + "; make test; git push"
        let tool = ChatToolCall(id: "test", name: "Bash", state: .completed,
                                input: .object(["command": .string(command)]), createdAt: 0)
        let card = toolSummaryPresentation(tool, basePath: nil, width: .row)
        XCTAssertEqual(card.line?.tail, "; git push")
        XCTAssertEqual(chatTerminalCommand(tool.input), command)
    }
}
