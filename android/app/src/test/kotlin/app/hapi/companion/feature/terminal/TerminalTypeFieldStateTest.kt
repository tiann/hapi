package app.hapi.companion.feature.terminal

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The retained typing buffer of [TerminalTypeField]: IME edits translated to
 * terminal bytes (the soft keyboard's Backspace arrives as a text edit, not a
 * key event) and the bookkeeping that keeps the buffer in step with the PTY's
 * line after quick keys, paste and hardware keys. Edits are diffed against
 * what the PTY holds, so IME composition (and IMEs re-marking already-sent
 * text as their composing region) never turns into stray bytes.
 */
class TerminalTypeFieldStateTest {

    private fun value(text: String, caret: Int = text.length, composing: IntRange? = null) = TextFieldValue(
        text = text,
        selection = TextRange(caret),
        composition = composing?.let { TextRange(it.first, it.last + 1) },
    )

    private val DEL = "\u007f"

    // ------------------------------------------------------- IME edits --

    @Test
    fun typingSendsCommittedTextVerbatimWithTheCaretAtTheEnd() {
        val state = TerminalTypeFieldState()
        assertEquals("diag", state.onImeEdit(value("diag")))
        assertEquals("diag", state.value.text)
        assertEquals(TextRange(4), state.value.selection)
        assertNull(state.onImeEdit(value("diag"))) // no-op recomposition
    }

    @Test
    fun softBackspaceSendsOneDelPerDeletedCodePoint() {
        // The regression: the field used to clear after every send, so
        // deleteSurroundingText(1, 0) hit an empty buffer and nothing reached
        // the PTY.
        val state = TerminalTypeFieldState(value("diag"))
        assertEquals(DEL, state.onImeEdit(value("dia")))
        assertEquals(DEL.repeat(2), state.onImeEdit(value("d")))
        assertEquals("d", state.value.text)
        assertEquals(TextRange(1), state.value.selection)
    }

    @Test
    fun deletingASurrogatePairIsOneKeystroke() {
        val state = TerminalTypeFieldState(value("a😀"))
        assertEquals(DEL, state.onImeEdit(value("a")))
    }

    @Test
    fun deletingFromTheMiddleStillCountsTheDeletedCharacters() {
        // The caret is normally kept at the end, but the byte count holds for
        // any deletion the IME performs.
        val state = TerminalTypeFieldState(value("abc", caret = 2))
        assertEquals(DEL, state.onImeEdit(value("ac", caret = 1)))
    }

    @Test
    fun composingTextIsSentOnlyOnceCommitted() {
        // Gboard rewrites the composing word on every keystroke; none of that
        // may reach the PTY until the word is committed.
        val state = TerminalTypeFieldState()
        assertNull(state.onImeEdit(value("hel", composing = 0..2)))
        assertEquals("hel", state.value.text) // the field still shows the composition
        assertTrue(state.hasPendingDraft)
        assertNull(state.onImeEdit(value("hell", composing = 0..3)))
        assertNull(state.onImeEdit(value("hel", composing = 0..2))) // Backspace inside the word
        assertEquals("hello", state.onImeEdit(value("hello")))
        assertEquals("hello", state.value.text)
        assertFalse(state.hasPendingDraft)
    }

    @Test
    fun composingRegionOverAlreadySentTextIsNotADeletion() {
        // LatinIME and Gboard re-mark the word at the caret as their composing
        // region after an input restart (seen on the emulator's IME): the
        // text was already sent, so nothing may go out — and it is not a
        // draft either, so hardware keys still reach the PTY.
        val state = TerminalTypeFieldState(value("diag"))
        assertNull(state.onImeEdit(value("diag", composing = 0..3)))
        assertFalse(state.hasPendingDraft)
        assertNull(state.onImeEdit(value("diag", composing = 0..4)))
        assertFalse(state.hasPendingDraft)
        assertNull(state.onImeEdit(value("diag")))
    }

    @Test
    fun typingIntoARemarkedCompositionIsHeldBackUntilCommit() {
        // The IME keeps composing over "di" (already sent) and the user adds
        // "g": only the new letter is pending, and it goes out on commit.
        val state = TerminalTypeFieldState(value("di"))
        assertNull(state.onImeEdit(value("dig", composing = 0..2)))
        assertTrue(state.hasPendingDraft)
        assertNull(state.onImeEdit(value("dig", composing = 0..3)))
        assertTrue(state.hasPendingDraft)
        assertEquals("g", state.onImeEdit(value("dig")))
        assertFalse(state.hasPendingDraft)
        assertEquals("dig", state.value.text)
    }

    @Test
    fun backspaceInsideARemarkedCompositionDeletesTheSentCharacter() {
        // Composing over "di", Backspace: the IME drops the "i" the PTY
        // already echoed — exactly one DEL, and the line tracks it.
        val state = TerminalTypeFieldState(value("di"))
        assertEquals(DEL, state.onImeEdit(value("d", composing = 0..0)))
        assertFalse(state.hasPendingDraft)
        assertEquals("d", state.value.text)
        assertNull(state.onImeEdit(value("d")))
    }

    @Test
    fun aSuggestionThatReplacesTheComposingWordSendsTheReplacementOnce() {
        val state = TerminalTypeFieldState()
        assertNull(state.onImeEdit(value("teh", composing = 0..2)))
        assertEquals("the", state.onImeEdit(value("the")))
    }

    @Test
    fun textCommittedAlongsideANewCompositionIsSentNow() {
        // One IME edit can commit the previous word and start the next: only
        // the committed part goes out.
        val state = TerminalTypeFieldState()
        assertEquals("hi ", state.onImeEdit(value("hi the", caret = 5, composing = 3..5)))
        // "the" committed, " re" is the new composition.
        assertEquals("the ", state.onImeEdit(value("hi the re", caret = 9, composing = 7..9)))
    }

    @Test
    fun newlineIsNormalizedToCarriageReturn() {
        val state = TerminalTypeFieldState()
        assertEquals("a\rb", state.onImeEdit(value("a\nb")))
    }

    @Test
    fun replacingCommittedTextSendsTheDeletesThenTheInsertedText() {
        // Autocorrect of an already-committed word: the minimal diff is two
        // deletes and "he", which leaves the PTY line as "x the" as well.
        val state = TerminalTypeFieldState(value("x teh"))
        assertEquals(DEL.repeat(2) + "he", state.onImeEdit(value("x the")))
    }

    @Test
    fun directTypeEditWithholdsOnlyThePartInsideTheComposition() {
        // Nothing sent yet, "hi " committed, "the" composing.
        val edit = directTypeEdit("", value("hi the", caret = 6, composing = 3..5))
        assertEquals("hi ", edit?.bytes)
        assertEquals("hi ", edit?.sentAfter)
        // Draft grows; the committed part did not.
        assertNull(directTypeEdit("hi ", value("hi there", caret = 9, composing = 3..9)))
        // Committed: the whole word goes out.
        val committed = directTypeEdit("hi ", value("hi there"))
        assertEquals("there", committed?.bytes)
        assertEquals("hi there", committed?.sentAfter)
    }

    @Test
    fun caretIsKeptAtTheEndWhileNothingIsComposed() {
        val state = TerminalTypeFieldState(value("abc"))
        assertNull(state.onImeEdit(value("abc", caret = 1))) // tap inside the text
        assertEquals(TextRange(3), state.value.selection)
    }

    // ------------------------------------------------- other dispatch paths --

    @Test
    fun controlKeysDropTheBufferAndShortPastesJoinIt() {
        val state = TerminalTypeFieldState(value("ls"))
        state.syncAfterDispatch("\r", typed = false) // quick-key Enter / ImeAction.Send
        assertEquals("", state.value.text)

        state.syncAfterDispatch("echo hi", typed = false) // paste
        assertEquals("echo hi", state.value.text)
        state.syncAfterDispatch("\u001b[A", typed = false) // hardware arrow
        assertEquals("", state.value.text)

        state.syncAfterDispatch("", typed = false) // nothing sent: nothing changes
        assertEquals("", state.value.text)
    }

    @Test
    fun hardwareBackspaceTrimsWhatThePtyErasedSoSoftBackspaceCanContinue() {
        val state = TerminalTypeFieldState(value("abc"))
        state.syncAfterDispatch(DEL, typed = false)
        assertEquals("ab", state.value.text)
        // The soft keyboard's Backspace picks up where the hardware one stopped.
        assertEquals(DEL, state.onImeEdit(value("a")))
        state.syncAfterDispatch(DEL.repeat(2), typed = false) // past the start: stays empty
        assertEquals("", state.value.text)
        assertEquals(TextRange(0), state.value.selection)
    }

    @Test
    fun typedBytesLeaveTheBufferAloneUnlessAModifierMadeThemAControlSequence() {
        val state = TerminalTypeFieldState(value("ab"))
        state.syncAfterDispatch("c", typed = true) // the IME edit already appended it
        assertEquals("ab", state.value.text)
        state.syncAfterDispatch(DEL, typed = true) // …and already removed it
        assertEquals("ab", state.value.text)
        state.syncAfterDispatch("\u0003", typed = true) // sticky Ctrl + typed c = Ctrl+C
        assertEquals("", state.value.text)
    }

    @Test
    fun aLongPasteDropsTheBufferInsteadOfRetainingIt() {
        val state = TerminalTypeFieldState()
        state.syncAfterDispatch("x".repeat(200), typed = false)
        assertEquals(200, state.value.text.length)
        state.syncAfterDispatch("x".repeat(201), typed = false)
        assertEquals("", state.value.text)
    }

    @Test
    fun pendingDraftGoesOutBeforeAControlKeyAndIsNotSentTwice() {
        // Gboard composing "the" after the committed "hi " when a hardware
        // Enter arrives: the draft must precede the CR, and the IME's own
        // commit afterwards must not send it again.
        val state = TerminalTypeFieldState()
        assertEquals("hi ", state.onImeEdit(value("hi the", caret = 6, composing = 3..5)))
        assertEquals("the", state.takePendingDraft())
        assertFalse(state.hasPendingDraft)
        assertNull(state.onImeEdit(value("hi there", caret = 9, composing = 3..9)))
        assertNull(state.onImeEdit(value("hi the", caret = 6)))
        // Nothing pending: nothing to take (a composing region over sent
        // text is not a draft).
        assertNull(state.takePendingDraft())
    }

    @Test
    fun resetForgetsTheLine() {
        val state = TerminalTypeFieldState(value("ls"))
        state.reset()
        assertEquals("", state.value.text)
        assertEquals(TextRange(0), state.value.selection)
    }

    @Test
    fun theTextFieldsRemovalEchoOfADiscardedLineIsNotTypedAgain() {
        // Compose's text field re-publishes its last composed text when it is
        // removed while focused (onBlur → LegacyTextFieldState.onValueChange).
        // The agent panel resets the line and drops the field in the same
        // frame when the gate closes; without this the echo would put the
        // discarded line back and the next soft Backspace would send DEL for
        // a PTY that is gone.
        val state = TerminalTypeFieldState(value("abc"))
        state.reset()
        assertNull(state.onImeEdit(value("abc"))) // the echo, not the user
        assertEquals("", state.value.text)
        // The next real keystroke after the reset goes out normally.
        assertEquals("x", state.onImeEdit(value("x")))
    }

    @Test
    fun aDifferentFirstEditAfterAResetIsNotMistakenForTheEcho() {
        val state = TerminalTypeFieldState(value("abc"))
        state.reset()
        assertEquals("a", state.onImeEdit(value("a")))
        // The guard is spent on that first edit: a later "abc" is an ordinary
        // insertion of "bc" after what the PTY holds ("a").
        assertEquals("bc", state.onImeEdit(value("abc")))
    }

    @Test
    fun backspaceQuickKeyOnLoneLowSurrogateDoesNotCrash() {
        val state = TerminalTypeFieldState(value("\uDC00"))
        state.syncAfterDispatch("\u007f", typed = false)
        assertEquals("", state.value.text)
        assertEquals(TextRange(0), state.value.selection)
    }
}
