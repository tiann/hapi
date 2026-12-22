import Foundation
import HapiClient
import Testing

@Suite("DiffReviewStore")
@MainActor
struct DiffReviewStoreTests {
    private func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suiteName = "hapi.diffReview.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        return (defaults, suiteName)
    }

    @Test func upsertsReplacesPersistsAndClearsComments() {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = DiffReviewStore(scope: "hub-a", defaults: defaults)
        let first = DiffReviewComment(
            path: "src/app.swift",
            staged: false,
            lineNumber: 12,
            lineKind: .addition,
            snippet: "+ let x = 1",
            comment: "  Rename x to count  "
        )
        store.upsert(first, sessionId: "s1")

        #expect(store.comments(forSession: "s1").count == 1)
        #expect(store.comments(forSession: "s1").first?.comment == "Rename x to count")
        #expect(store.commentedLineKeys(forSession: "s1", path: "src/app.swift", staged: false) == ["12:addition"])

        // Same line replaces rather than duplicating.
        let updated = DiffReviewComment(
            path: "src/app.swift",
            staged: false,
            lineNumber: 12,
            lineKind: .addition,
            snippet: "+ let x = 1",
            comment: "Use itemCount"
        )
        store.upsert(updated, sessionId: "s1")
        #expect(store.comments(forSession: "s1").count == 1)
        #expect(store.comments(forSession: "s1").first?.comment == "Use itemCount")

        // Survives reload from UserDefaults.
        let reloaded = DiffReviewStore(scope: "hub-a", defaults: defaults)
        #expect(reloaded.comments(forSession: "s1").count == 1)
        #expect(reloaded.comments(forSession: "s1").first?.comment == "Use itemCount")

        // Blank comment removes the line entry.
        var cleared = updated
        cleared.comment = "   \n "
        reloaded.upsert(cleared, sessionId: "s1")
        #expect(reloaded.comments(forSession: "s1").isEmpty)
    }

    @Test func formatsGroupedReviewPromptWithDiffSnippets() {
        let comments = [
            DiffReviewComment(
                path: "Sources/A.swift",
                staged: false,
                lineNumber: 40,
                lineKind: .addition,
                snippet: "  func f() {\n+     fatalError()\n  }",
                comment: "Throw an error instead of crashing."
            ),
            DiffReviewComment(
                path: "Sources/B.swift",
                staged: true,
                lineNumber: 8,
                lineKind: .deletion,
                snippet: "- guard ok else { return }",
                comment: "Keep this guard."
            ),
            DiffReviewComment(
                path: "Sources/A.swift",
                staged: false,
                lineNumber: 10,
                lineKind: .context,
                snippet: "  let timeout = 5",
                comment: "Make timeout configurable."
            ),
        ]

        let prompt = DiffReviewStore.formatReviewPrompt(comments)
        #expect(prompt.contains("### `Sources/A.swift`"))
        #expect(prompt.contains("### `Sources/B.swift`"))
        #expect(prompt.contains("**Line 10** (context):"))
        #expect(prompt.contains("**Line 40** (added):"))
        #expect(prompt.contains("**Line 8** (staged, removed):"))
        #expect(prompt.contains("```diff\n  func f() {\n+     fatalError()\n  }\n```"))
        // Line 10 should sort before line 40 within Sources/A.swift.
        let r10 = prompt.range(of: "**Line 10**")!.lowerBound
        let r40 = prompt.range(of: "**Line 40**")!.lowerBound
        #expect(r10 < r40)
    }

    @Test(arguments: [true, false])
    func reviewSendKeepsUnsentDraftsOnTheReplacementSession(accepted: Bool) async {
        let (defaults, suiteName) = makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = DiffReviewStore(scope: "resume", defaults: defaults)
        func draft(_ line: Int, _ text: String) -> DiffReviewComment {
            DiffReviewComment(path: "A.swift", staged: false, lineNumber: line, lineKind: .context,
                              snippet: "", comment: text)
        }
        store.upsert(draft(1, "Submitted"), sessionId: "old")
        var edited = draft(2, "Old wording")
        store.upsert(edited, sessionId: "old")
        store.upsert(draft(2, "Existing target draft"), sessionId: "new")

        await store.send(sessionId: "old") { prompt, source in
            #expect(source == "old")
            #expect(prompt.contains("Old wording"))
            await store.send(sessionId: "old") { _, _ in
                Issue.record("A review send is already in progress")
                return (false, "old")
            }
            edited.comment = "New wording"
            store.upsert(edited, sessionId: "old")
            return (accepted, "new")
        }
        store.upsert(draft(3, "Saved from the open editor"), sessionId: "old")

        let reloaded = DiffReviewStore(scope: "resume", defaults: defaults)
        #expect(reloaded.comments(forSession: "old").isEmpty)
        let expected = ["Existing target draft"] + (accepted ? [] : ["Submitted"])
            + ["New wording", "Saved from the open editor"]
        #expect(reloaded.comments(forSession: "new").map(\.comment) == expected)
        #expect(store.sendFailed(sessionId: "new") == !accepted)
    }
}
