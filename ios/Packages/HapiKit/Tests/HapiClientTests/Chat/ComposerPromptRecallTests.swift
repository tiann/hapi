import HapiClient
import Testing

@Suite("ComposerPromptRecall")
struct ComposerPromptRecallTests {
    @Test func entersRecallOnlyWhenEmptyAndStepsThroughHistory() {
        var recall = ComposerPromptRecall()
        let history = ["latest prompt", "latest prompt", "earlier prompt", "oldest prompt"]

        // Non-empty live draft does not hijack up-arrow caret navigation.
        #expect(recall.stepUp(currentText: "in progress", history: history) == nil)
        #expect(!recall.isActive)

        // Empty draft steps newest → oldest, collapsing consecutive duplicates.
        #expect(recall.stepUp(currentText: "", history: history) == "latest prompt")
        #expect(recall.index == 0)
        #expect(recall.stepUp(currentText: "latest prompt", history: history) == "earlier prompt")
        #expect(recall.index == 1)
        #expect(recall.stepUp(currentText: "earlier prompt", history: history) == "oldest prompt")
        #expect(recall.index == 2)
        // Clamps at oldest.
        #expect(recall.stepUp(currentText: "oldest prompt", history: history) == "oldest prompt")
        #expect(recall.index == 2)

        // Stepping back down returns through newer prompts and finally clears recall.
        #expect(recall.stepDown(history: history) == "earlier prompt")
        #expect(recall.stepDown(history: history) == "latest prompt")
        #expect(recall.stepDown(history: history) == "")
        #expect(!recall.isActive)
        #expect(recall.stepDown(history: history) == nil)
    }

    @Test func resetExitsRecallImmediately() {
        var recall = ComposerPromptRecall()
        #expect(recall.stepUp(currentText: "", history: ["one", "two"]) == "one")
        recall.reset()
        #expect(!recall.isActive)
        #expect(recall.stepDown(history: ["one", "two"]) == nil)
    }
}
