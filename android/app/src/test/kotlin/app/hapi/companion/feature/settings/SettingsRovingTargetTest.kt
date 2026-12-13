package app.hapi.companion.feature.settings

import androidx.compose.ui.input.key.Key
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * P6w C, without Compose: where the arrow keys, Home and End take a one-of-N
 * group (web `useRovingRadioGroup`).
 *
 * The usage range used to be a row of `Role.RadioButton` buttons with no group
 * around them and no key handling at all: every option was its own tab stop and
 * the arrows did nothing. The group now answers the keys the radio pattern
 * promises — next/previous with a wrap at the ends, Home and End for the ends —
 * and the focus follows the selection, which is what these targets decide.
 */
class SettingsRovingTargetTest {

    @Test
    fun `right and down go to the next option, wrapping at the end`() {
        assertEquals(1, settingsRovingTarget(0, count = 3, key = Key.DirectionRight))
        assertEquals(2, settingsRovingTarget(1, count = 3, key = Key.DirectionDown))
        assertEquals(0, settingsRovingTarget(2, count = 3, key = Key.DirectionRight))
    }

    @Test
    fun `left and up go to the previous option, wrapping at the start`() {
        assertEquals(0, settingsRovingTarget(1, count = 3, key = Key.DirectionLeft))
        assertEquals(1, settingsRovingTarget(2, count = 3, key = Key.DirectionUp))
        assertEquals(2, settingsRovingTarget(0, count = 3, key = Key.DirectionLeft))
    }

    @Test
    fun `home and end go to the ends`() {
        assertEquals(0, settingsRovingTarget(2, count = 3, key = Key.MoveHome))
        assertEquals(2, settingsRovingTarget(0, count = 3, key = Key.MoveEnd))
        // Already there: still the same place, and the focus is asked for again.
        assertEquals(0, settingsRovingTarget(0, count = 3, key = Key.MoveHome))
    }

    @Test
    fun `every other key stays with the option`() {
        assertNull(settingsRovingTarget(0, count = 3, key = Key.Enter))
        assertNull(settingsRovingTarget(0, count = 3, key = Key.Spacebar))
        assertNull(settingsRovingTarget(0, count = 3, key = Key.Tab))
        assertNull(settingsRovingTarget(0, count = 3, key = Key.A))
    }

    @Test
    fun `an empty group has nowhere to go`() {
        assertNull(settingsRovingTarget(0, count = 0, key = Key.DirectionRight))
        assertNull(settingsRovingTarget(0, count = 0, key = Key.MoveHome))
    }

    // -------------------------------------------------- selection follows --

    /** What one key press on the group came to: the picks asked for, and where it left the group. */
    private data class Pressed(val picks: List<Int>, val landed: Int?)

    private fun press(index: Int, key: Key, count: Int = 3): Pressed {
        val picks = mutableListOf<Int>()
        val landed = settingsRovingMove(index, count, key) { picks += it }
        return Pressed(picks, landed)
    }

    @Test
    fun `the selection moves with the key and the key is answered`() {
        assertEquals(Pressed(picks = listOf(1), landed = 1), press(0, Key.DirectionRight))
        assertEquals(Pressed(picks = listOf(2), landed = 2), press(0, Key.MoveEnd))
        assertEquals(Pressed(picks = listOf(0), landed = 0), press(2, Key.DirectionDown))
    }

    @Test
    fun `a key that lands where it already is asks for nothing`() {
        // Home on the first option: nothing to change, but the group still answers the key.
        assertEquals(Pressed(picks = emptyList(), landed = 0), press(0, Key.MoveHome))
        assertEquals(Pressed(picks = emptyList(), landed = 2), press(2, Key.MoveEnd))
    }

    @Test
    fun `a key the group does not answer is left to the option`() {
        assertEquals(Pressed(picks = emptyList(), landed = null), press(0, Key.Enter))
        assertEquals(Pressed(picks = emptyList(), landed = null), press(0, Key.Spacebar))
        assertEquals(Pressed(picks = emptyList(), landed = null), press(0, Key.Tab))
    }
}
