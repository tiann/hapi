import Foundation
import HapiProtocol
import Testing

@Suite("SessionExtrasApi")
struct SessionExtrasApiTests {
    @Test func decodesContentSearchAndSkillsResponses() throws {
        let searchJSON = """
        {
            "matches": [
                {
                    "messageId": "m-1",
                    "role": "assistant",
                    "seq": 42,
                    "createdAt": 1700000000000,
                    "snippet": "Fixed the SSE reconnect race",
                    "truncated": false
                }
            ],
            "total": 1,
            "hasPotentiallyIncompleteResults": false
        }
        """
        let search = try JSONDecoder().decode(SessionContentMatchesResponse.self, from: Data(searchJSON.utf8))
        #expect(search.total == 1)
        #expect(search.matches.first?.messageId == "m-1")
        #expect(search.matches.first?.role == "assistant")

        let skillsJSON = """
        {
            "success": true,
            "skills": [
                { "name": "commit", "description": "Create a clean git commit" },
                { "name": "review" }
            ]
        }
        """
        let skills = try JSONDecoder().decode(SkillsResponse.self, from: Data(skillsJSON.utf8))
        #expect(skills.success)
        #expect(skills.skills?.count == 2)
        #expect(skills.skills?.first?.name == "commit")
    }

    @Test func resolvesPrChipDisplayPrecedenceAndStaleness() throws {
        let nowMs = 1_700_000_000_000
        let fresh = nowMs - 60_000

        let merged = ExternalRef(
            repo: "tiann/hapi",
            number: 123,
            url: "https://github.com/tiann/hapi/pull/123",
            role: "primary",
            openState: "merged",
            checks: "pass",
            merge: "clean",
            statusCheckedAt: fresh
        )
        let mergedDisplay = PrChipDisplay.resolve(from: merged, nowMs: nowMs)
        #expect(mergedDisplay.tone == .merged)
        #expect(mergedDisplay.label == "merged")
        #expect(!mergedDisplay.stale)

        let failing = ExternalRef(
            repo: "tiann/hapi",
            number: 456,
            url: "https://github.com/tiann/hapi/pull/456",
            role: "primary",
            openState: "open",
            checks: "fail",
            merge: "clean",
            statusCheckedAt: fresh
        )
        #expect(PrChipDisplay.resolve(from: failing, nowMs: nowMs).tone == .needsWork)
        #expect(PrChipDisplay.resolve(from: failing, nowMs: nowMs).label == "checks failed")

        let ready = ExternalRef(
            repo: "tiann/hapi",
            number: 789,
            url: "https://github.com/tiann/hapi/pull/789",
            role: "primary",
            openState: "open",
            checks: "pass",
            merge: "clean",
            statusCheckedAt: fresh
        )
        #expect(PrChipDisplay.resolve(from: ready, nowMs: nowMs).tone == .ok)
        #expect(PrChipDisplay.resolve(from: ready, nowMs: nowMs).label == "ready to merge")

        let stale = ExternalRef(
            repo: "tiann/hapi",
            number: 999,
            url: "https://github.com/tiann/hapi/pull/999",
            role: "primary",
            openState: "open",
            checks: "pass",
            statusCheckedAt: nowMs - (3 * 60 * 60 * 1_000)
        )
        let staleDisplay = PrChipDisplay.resolve(from: stale, nowMs: nowMs)
        #expect(staleDisplay.stale)
        #expect(staleDisplay.tone == .unknown)
    }
}
