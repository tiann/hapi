package app.hapi.companion.feature.sessions

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Web `RenameSessionDialog.handleSubmit` routing: only a draft nobody touched
 * closes without a request; a draft whose last change was Generate goes to the
 * summary endpoint (whether or not it was typed into earlier); anything typed
 * after that, or any manual draft, goes through rename.
 */
class RenameSubmitTest {
    private fun routing(name: String, edited: Boolean = false, generated: Boolean = false, summary: Boolean = true) =
        renameSubmit(name, draftEdited = edited, generatedDraft = generated, summaryAvailable = summary)

    @Test
    fun `an untouched manual draft closes without a request`() {
        assertEquals(RenameSubmit.Close, routing("Summary title"))
        // Leading/trailing whitespace on the untouched draft does not change that.
        assertEquals(RenameSubmit.Close, routing("  Summary title  "))
    }

    @Test
    fun `a draft edited back to the original text saves as a rename`() {
        // A summary-derived title whose `metadata.name` is unset: the keystrokes are
        // a manual choice, or the next agent summary replaces the title.
        assertEquals(RenameSubmit.Save("Summary title", generated = false), routing("Summary title", edited = true))
        assertEquals(RenameSubmit.Save("Renamed", generated = false), routing("  Renamed  ", edited = true))
    }

    @Test
    fun `an unedited generated title saves through the summary endpoint`() {
        assertEquals(RenameSubmit.Save("AI title", generated = true), routing("  AI title  ", generated = true))
    }

    @Test
    fun `a generated title edited afterwards saves as a rename`() {
        // Typing after Generate flips the draft back to manual (web `draftSource = 'manual'`), so
        // the edited suggestion is a manual title.
        assertEquals(RenameSubmit.Save("AI title!", generated = false), routing("AI title!", edited = true, generated = false))
    }

    @Test
    fun `a draft typed first and then replaced by Generate saves through the summary endpoint`() {
        // Web `handleGenerate` sets draftSource = 'generated' and leaves draftEdited alone, so
        // earlier keystrokes do not decide the endpoint: handleSubmit reads `untouchedTitle` as
        // false and takes the `draftSource === 'generated'` branch. The user typed, clicked
        // Generate to replace the whole draft, and saved the suggestion untouched.
        assertEquals(RenameSubmit.Save("AI title", generated = true), routing("AI title", edited = true, generated = true))
        // Same draft without a summary endpoint (the chat screen wires none): still saved, as a rename.
        assertEquals(RenameSubmit.Save("AI title", generated = false), routing("AI title", edited = true, generated = true, summary = false))
    }

    @Test
    fun `a generated title falls back to rename without a summary endpoint`() {
        // The chat screen wires no summary callback: the suggestion still saves.
        assertEquals(RenameSubmit.Save("AI title", generated = false), routing("AI title", generated = true, summary = false))
    }

    @Test
    fun `a blank draft is blocked`() {
        assertEquals(RenameSubmit.Blocked, routing("   "))
        assertEquals(RenameSubmit.Blocked, routing("", edited = true))
        assertEquals(RenameSubmit.Blocked, routing(" ", generated = true))
    }
}
