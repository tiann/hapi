package app.hapi.companion.feature.terminal

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Port-verification of the web input logic (terminal.tsx command send +
 * QuickKeys modifier state machine) — golden cases mirror the web behavior.
 */
class TerminalInputTest {

    // ---------------------------------------------- buildTerminalCommandSequence --

    @Test
    fun plainCommandGetsTrailingCarriageReturn() {
        assertEquals("ls -la\r", buildTerminalCommandSequence("ls -la"))
    }

    @Test
    fun multilineDraftTurnsEveryNewlineIntoCr() {
        assertEquals("echo a\recho b\r", buildTerminalCommandSequence("echo a\necho b"))
    }

    @Test
    fun crlfCollapsesToSingleCr() {
        assertEquals("echo a\r", buildTerminalCommandSequence("echo a\r\n"))
    }

    @Test
    fun alreadyTerminatedCommandIsNotDoubleTerminated() {
        assertEquals("cd /\r", buildTerminalCommandSequence("cd /\r"))
    }

    @Test
    fun trailingSpaceSurvivesVerbatim() {
        assertEquals("cd \r", buildTerminalCommandSequence("cd "))
    }

    @Test
    fun emptyDraftStillSubmitsOneCr() {
        assertEquals("\r", buildTerminalCommandSequence(""))
    }

    // -------------------------------------------------------- applyModifierState --

    @Test
    fun noModifiersPassSequenceThrough() {
        assertEquals("x", applyModifierState("x", ModifierState()))
    }

    @Test
    fun ctrlMapsSingleLetterToControlCode() {
        // 'c' (99) − 64 = ETX (3): asserted by code, not a literal escape.
        assertEquals(3, applyModifierState("c", ModifierState(ctrl = true))[0].code)
    }

    @Test
    fun ctrlIsCaseInsensitive() {
        val upper = applyModifierState("C", ModifierState(ctrl = true))
        val lower = applyModifierState("c", ModifierState(ctrl = true))
        assertEquals(upper, lower)
        assertEquals(3, upper[0].code)
    }

    @Test
    fun altPrefixesEscape() {
        assertEquals(27, applyModifierState("x", ModifierState(alt = true))[0].code)
        assertEquals("x", applyModifierState("x", ModifierState(alt = true)).substring(1))
    }

    @Test
    fun ctrlAltTogetherOnlyAppliesAlt() {
        // Web parity: the ctrl branch checks modified.length AFTER the alt
        // prefix, so a ctrl+alt combination sends ESC+letter, not ESC+C0.
        val modified = applyModifierState("c", ModifierState(ctrl = true, alt = true))
        assertEquals(listOf(27, 99), modified.map { it.code })
    }

    @Test
    fun ctrlDoesNotApplyToMultiCharSequences() {
        // Arrow keys under sticky Ctrl pass through unmodified (web behavior).
        val arrow = DIRECT_KEY_PAGES.getValue("navigation").first { it.label == "→" }.sequence!!
        assertEquals(arrow, applyModifierState(arrow, ModifierState(ctrl = true)))
    }

    @Test
    fun ctrlIgnoresNonLetters() {
        assertEquals("1", applyModifierState("1", ModifierState(ctrl = true)))
    }

    // ------------------------------------------------------ shouldResetModifiers --

    @Test
    fun modifiersResetAfterRealSequence() {
        assertTrue(shouldResetModifiers("x", ModifierState(ctrl = true)))
        assertTrue(shouldResetModifiers("x", ModifierState(alt = true)))
    }

    @Test
    fun noModifiersMeansNothingToReset() {
        assertFalse(shouldResetModifiers("x", ModifierState()))
    }

    @Test
    fun emptySequenceKeepsStickyModifiers() {
        assertFalse(shouldResetModifiers("", ModifierState(ctrl = true)))
    }

    // ------------------------------------------------------------ paste plan --

    @Test
    fun clipboardTextGoesStraightToThePty() {
        assertEquals(TerminalPastePlan.SEND, terminalPastePlan("ls -la", readFailed = false))
    }

    @Test
    fun emptyClipboardIsIgnoredWithoutADialog() {
        // Web `handlePasteAction`: `if (!clipboardText) return` — an empty read
        // is silence, not the manual paste dialog.
        assertEquals(TerminalPastePlan.IGNORE, terminalPastePlan("", readFailed = false))
        assertEquals(TerminalPastePlan.IGNORE, terminalPastePlan(null, readFailed = false))
    }

    @Test
    fun failedClipboardReadAsksForManualPaste() {
        // Web falls through to `setPasteDialogOpen(true)` after a throw.
        assertEquals(TerminalPastePlan.ASK, terminalPastePlan(null, readFailed = true))
        // A throw wins even when a platform handed back text with it.
        assertEquals(TerminalPastePlan.ASK, terminalPastePlan("stale", readFailed = true))
    }

    @Test
    fun whitespaceClipboardStillCountsAsText() {
        // The web only rejects an EMPTY string; a newline is a legitimate paste.
        assertEquals(TerminalPastePlan.SEND, terminalPastePlan("\n", readFailed = false))
    }

    // ---------------------------------------------------------------- tables --

    @Test
    fun controlPageSequencesAreTheDocumentedEscapeBytes() {
        val control = DIRECT_KEY_PAGES.getValue("control")
        // Codes asserted numerically: the wire contract is bytes, not glyphs.
        assertEquals(27, control.first { it.label == "Esc" }.sequence!![0].code)
        assertEquals(3, control.first { it.label == "Ctrl+C" }.sequence!![0].code)
        assertEquals(4, control.first { it.label == "Ctrl+D" }.sequence!![0].code)
        assertEquals(26, control.first { it.label == "Ctrl+Z" }.sequence!![0].code)
        assertEquals(12, control.first { it.label == "Ctrl+L" }.sequence!![0].code)
        assertEquals(24, control.first { it.label == "Ctrl+X" }.sequence!![0].code)
        assertEquals(19, control.first { it.label == "Ctrl+S" }.sequence!![0].code)
        assertEquals(13, control.first { it.label == "Enter" }.sequence!![0].code)
    }

    @Test
    fun navigationPageSendsCsiSequences() {
        val navigation = DIRECT_KEY_PAGES.getValue("navigation")
        // Arrow up = ESC [ A; Del = ESC [ 3 ~; ⌫ = DEL (127).
        val up = navigation.first { it.label == "↑" }.sequence!!
        assertEquals(listOf(27, 91, 65), up.map { it.code })
        val delete = navigation.first { it.label == "Del" }.sequence!!
        assertEquals(listOf(27, 91, 51, 126), delete.map { it.code })
        assertEquals(127, navigation.first { it.label == "⌫" }.sequence!![0].code)
    }

    @Test
    fun controlPageSendsShiftTabAndTab() {
        val control = DIRECT_KEY_PAGES.getValue("control")
        // ⇧Tab lives on the control page (web table): ESC [ Z.
        val shiftTab = control.first { it.label == "⇧Tab" }.sequence!!
        assertEquals(listOf(27, 91, 90), shiftTab.map { it.code })
        assertEquals(9, control.first { it.label == "Tab" }.sequence!![0].code)
    }

    @Test
    fun modifierTogglesCarryNoSequence() {
        val control = DIRECT_KEY_PAGES.getValue("control")
        val ctrl = control.first { it.modifier == MODIFIER_CTRL }
        val alt = control.first { it.modifier == MODIFIER_ALT }
        assertEquals(null, ctrl.sequence)
        assertEquals(null, alt.sequence)
    }

    @Test
    fun pageOrderMatchesWeb() {
        assertEquals(listOf("control", "navigation", "shell", "symbols"), DIRECT_KEY_PAGE_IDS)
    }
}
