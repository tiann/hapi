package app.hapi.companion.feature.chat.composer

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.text.style.ReplacementSpan
import android.view.ContextThemeWrapper
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Drive the actual Editable, native key/context-menu handlers and InputConnection under Robolectric. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AtomicMentionEditTextTest {
    private val first = "[Peer](/sessions/12345678-first)"
    private val second = "[Peer](/sessions/12345678-second)"

    private fun field(wire: String): AtomicMentionEditText {
        val app = ApplicationProvider.getApplicationContext<Context>()
        return AtomicMentionEditText(ContextThemeWrapper(app, R.style.Theme_HapiCompanion)).apply {
            adopt(ComposerInputValue(ComposerSegments.fromSerialized(wire)))
        }
    }

    private fun AtomicMentionEditText.ids() = currentValue.edit.segments.filterIsInstance<ComposerSegment.Session>().map { it.id }

    private fun AtomicMentionEditText.key(code: Int, meta: Int = 0) {
        assertTrue(onKeyDown(code, KeyEvent(0L, 0L, KeyEvent.ACTION_DOWN, code, 0, meta)))
        onKeyUp(code, KeyEvent(0L, 1L, KeyEvent.ACTION_UP, code, 0, meta))
    }

    @Test fun `hard delete and both history directions preserve exact adjacent identities`() {
        val field = field(first + second + "!")
        assertEquals("\uFFFC\uFFFC!", field.text.toString())
        val spans = field.editableText.getSpans(0, 2, ReplacementSpan::class.java)
        assertEquals(2, spans.size)
        assertTrue(spans.all { field.editableText.getSpanEnd(it) - field.editableText.getSpanStart(it) == 1 })
        field.select(ComposerSelection(1))
        field.key(KeyEvent.KEYCODE_DEL)
        assertEquals(listOf("12345678-second"), field.ids())
        field.key(KeyEvent.KEYCODE_Z, KeyEvent.META_CTRL_ON)
        assertEquals(listOf("12345678-first", "12345678-second"), field.ids())
        assertEquals(ComposerSelection(1), field.currentValue.edit.selection)
        field.key(KeyEvent.KEYCODE_Z, KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON)
        assertEquals(listOf("12345678-second"), field.ids())
        field.onTextContextMenuItem(android.R.id.undo)
        field.select(ComposerSelection(1))
        field.key(KeyEvent.KEYCODE_FORWARD_DEL)
        assertEquals(listOf("12345678-first"), field.ids())
    }

    @Test fun `direct Editable edits use actual ranges even with identical placeholders`() {
        val field = field(first + second)
        field.editableText.delete(0, 1)
        assertEquals(second, field.currentValue.text)
        field.onTextContextMenuItem(android.R.id.undo)
        field.editableText.delete(1, 2)
        assertEquals(first, field.currentValue.text)
        field.editableText.insert(0, "\uFFFC")
        assertEquals("\uFFFD$first", field.currentValue.text)
    }

    @Test fun `native menu and hard keys copy cut and paste markdown at reverse selection or actual caret`() {
        val field = field(first + second + " @word")
        val clipboard = assertNotNull(field.context.getSystemService(ClipboardManager::class.java))
        field.select(ComposerSelection(2, 0))
        field.onTextContextMenuItem(android.R.id.copy)
        assertEquals(first + second, clipboard.primaryClip!!.getItemAt(0).text.toString())
        assertEquals(first + second + " @word", field.currentValue.text)
        field.key(KeyEvent.KEYCODE_X, KeyEvent.META_CTRL_ON)
        assertEquals(" @word", field.currentValue.mirror)
        field.select(ComposerSelection(3))
        field.key(KeyEvent.KEYCODE_V, KeyEvent.META_META_ON)
        assertEquals(" @w\uFFFC\uFFFCord", field.currentValue.mirror)
        assertEquals(listOf("12345678-first", "12345678-second"), field.ids())
        field.onTextContextMenuItem(android.R.id.undo)
        assertEquals(" @word", field.currentValue.mirror)
        assertEquals(ComposerSelection(3), field.currentValue.edit.selection)
        field.onPasteAttachment = { true }
        clipboard.setPrimaryClip(ClipData.newPlainText("attachment handled by screen", "ignored"))
        field.onTextContextMenuItem(android.R.id.paste)
        assertEquals(" @word", field.currentValue.mirror)
    }

    @Test fun `IME composing updates text beside an atom and history restores the original range`() {
        val field = field("a " + first + second + " xyz")
        val emitted = mutableListOf<ComposerInputValue>()
        field.onValueChange = { emitted += it }
        val original = field.currentValue.edit
        // Reverse select one atom (the second of the identical mirror glyphs) and replace it
        // with Chinese composition. The first atom survives every composition update.
        field.select(ComposerSelection(4, 3))
        val connection = assertNotNull(field.onCreateInputConnection(EditorInfo()))
        assertTrue(connection.setComposingText("中", 1))
        assertEquals("a \uFFFC中 xyz", field.currentValue.mirror)
        assertTrue(field.currentValue.composing)
        assertTrue(connection.setComposingText("中文", 1))
        assertEquals("a \uFFFC中文 xyz", field.currentValue.mirror)
        assertTrue(connection.commitText("中文", 1))
        assertFalse(field.currentValue.composing)
        assertEquals(listOf("12345678-first"), field.ids())
        assertEquals("a ${first}中文 xyz", field.currentValue.text)
        assertTrue(emitted.any { it.composing })
        assertFalse(emitted.last().composing)
        field.onTextContextMenuItem(android.R.id.undo)
        assertEquals(original.segments, field.currentValue.edit.segments)
        assertEquals(ComposerSelection(4, 3), field.currentValue.edit.selection)
    }

    @Test fun `IME deleteSurroundingText and a composing region never use the expanded label length`() {
        val field = field(first + second + " word")
        field.select(ComposerSelection(1))
        val connection = assertNotNull(field.onCreateInputConnection(EditorInfo()))
        assertTrue(connection.deleteSurroundingText(1, 0))
        assertEquals(second + " word", field.currentValue.text)
        // The remaining atom must not become a prediction-composing region.
        assertTrue(connection.setComposingRegion(0, 1))
        assertFalse(field.currentValue.composing)
        assertTrue(connection.setComposingRegion(2, 6))
        assertTrue(connection.setComposingText("new", 1))
        assertTrue(connection.finishComposingText())
        assertEquals(second + " new", field.currentValue.text)
    }

    @Test fun `hardware send reads the serialized document not the native mirror`() {
        val field = field("see $first")
        val sends = mutableListOf<String>()
        field.onSend = { sends += field.currentValue.text }
        field.key(KeyEvent.KEYCODE_ENTER, KeyEvent.META_CTRL_ON)
        field.setEnterBehavior(true)
        val info = EditorInfo()
        val connection = assertNotNull(field.onCreateInputConnection(info))
        assertEquals(EditorInfo.IME_ACTION_SEND, info.imeOptions and EditorInfo.IME_MASK_ACTION)
        assertEquals(0, info.imeOptions and EditorInfo.IME_FLAG_NO_ENTER_ACTION)
        assertTrue(connection.performEditorAction(EditorInfo.IME_ACTION_SEND))
        assertEquals(listOf("see $first", "see $first"), sends)
        assertEquals("see \uFFFC", field.currentValue.mirror)
    }

    @Test fun `suggestion and undo round trip segments while a draft reload resets history`() {
        val field = field("@pe")
        val old = field.currentValue
        val mention = ComposerSegments.applySuggestion(old.edit, ComposerSegments.session("12345678-first", "Peer"))
        val picked = old.copy(edit = mention, generation = 1)
        field.adopt(picked)
        assertEquals("\uFFFC ", field.currentValue.mirror)
        field.onTextContextMenuItem(android.R.id.undo)
        assertEquals("@pe", field.currentValue.mirror)
        // A delayed echo of the suggestion must not repaint it over Undo.
        field.adopt(picked)
        assertEquals("@pe", field.currentValue.mirror)
        field.onTextContextMenuItem(android.R.id.redo)
        assertEquals(first + " ", field.currentValue.text)
        field.adopt(picked.copy(edit = ComposerSegments.fromSerialized(""), generation = 2, historyGeneration = 1))
        field.onTextContextMenuItem(android.R.id.undo)
        assertEquals("", field.currentValue.text)
    }
}
