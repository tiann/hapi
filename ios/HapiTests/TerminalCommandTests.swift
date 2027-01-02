import XCTest
@testable import Hapi
@testable import HapiProtocol

final class TerminalCommandTests: XCTestCase {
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
        let command = String(repeating: "ls; ", count: 2000) + "git push; echo done"
        XCTAssertEqual(terminalLine(command, limit: TerminalWidth.row.title).text, "ls · git push +1999")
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
