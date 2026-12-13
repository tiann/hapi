package app.hapi.companion.feature.terminal

import android.content.Context
import android.graphics.Rect
import android.graphics.Typeface
import android.text.Editable
import android.text.InputType
import android.text.Selection
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.TextAttribute
import androidx.appcompat.widget.AppCompatEditText
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import app.hapi.companion.R

/** A keyboard surface for the PTY, deliberately not the command-mode draft. */
@Composable
internal fun TerminalDirectInput(
    enabled: Boolean,
    onData: (String) -> Unit,
    onPaste: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val label = stringResource(R.string.terminal_input_mode_direct)
    val colors = MaterialTheme.colorScheme
    val field = remember { arrayOfNulls<TerminalKeyboardField>(1) }
    AndroidView(
        modifier = modifier.heightIn(min = 48.dp)
            .border(1.dp, if (enabled) colors.outline else colors.outlineVariant, RoundedCornerShape(6.dp))
            .testTag("terminal-direct-input"),
        factory = { context -> TerminalKeyboardField(context).also { field[0] = it } },
        update = { view ->
            view.setTerminalEnabled(enabled)
            view.onData = onData
            view.onPaste = onPaste
            view.hint = label
            view.setTextColor(colors.onSurface.toArgb())
            view.setHintTextColor(colors.onSurfaceVariant.toArgb())
        },
        onRelease = { view ->
            view.setTerminalEnabled(false)
            field[0] = null
        },
    )
    LaunchedEffect(enabled) {
        if (enabled) field[0]?.requestFocus()
    }
}

/** Android owns IME composition; only committed text becomes terminal input. */
internal class TerminalKeyboardField(context: Context) : AppCompatEditText(context) {
    var onData: (String) -> Unit = {}
    var onPaste: () -> Unit = {}
    private var inputGeneration = 0
    private var deadAccent = 0

    init {
        background = null
        setSingleLine(true)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        imeOptions = EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        typeface = Typeface.MONOSPACE
        textSize = 13f
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        val padding = (12 * resources.displayMetrics.density).toInt()
        setPadding(padding, 0, padding, 0)
    }

    fun setTerminalEnabled(enabled: Boolean) {
        if (isEnabled == enabled) return
        isEnabled = enabled
        if (!enabled) {
            invalidateInput()
            clearFocus()
        }
    }

    private fun invalidateInput() {
        inputGeneration++
        deadAccent = 0
        clearPendingText(editableText)
    }

    override fun onFocusChanged(focused: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        // An old IME session must not flush its pending text on mode switch or reconnect.
        if (!focused) invalidateInput()
        super.onFocusChanged(focused, direction, previouslyFocusedRect)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        if (!isEnabled) return null
        val target = super.onCreateInputConnection(outAttrs) ?: return null
        val generation = ++inputGeneration
        return TerminalInputConnection(
            target = target,
            editable = { editableText },
            isCurrent = { isEnabled && inputGeneration == generation },
            onData = { onData(it) },
        )
    }

    override fun onTextContextMenuItem(id: Int): Boolean {
        if (id != android.R.id.paste && id != android.R.id.pasteAsPlainText) return super.onTextContextMenuItem(id)
        if (isEnabled) {
            clearPendingText(editableText)
            onPaste()
        }
        return true
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (!isEnabled) return false
        // The IME gets the first chance to finish/edit its composition, not the PTY.
        if (BaseInputConnection.getComposingSpanStart(editableText) >= 0) return super.onKeyDown(keyCode, event)
        if (keyCode == KeyEvent.KEYCODE_PASTE) {
            onPaste()
            return true
        }
        terminalSpecialKey(event)?.let { data ->
            deadAccent = 0
            onData(data)
            return true
        }
        val withoutModifiers = event.metaState and (KeyEvent.META_CTRL_MASK or KeyEvent.META_ALT_MASK).inv()
        // Right Alt may be AltGr. Let the keyboard's translated printable key win in that case.
        val altGrChar = if (event.metaState and KeyEvent.META_ALT_RIGHT_ON != 0) event.unicodeChar else 0
        val altGr = altGrChar > 0 && altGrChar != event.getUnicodeChar(withoutModifiers)
        val code = if (altGr) altGrChar else event.getUnicodeChar(withoutModifiers)
        if (code and KeyCharacterMap.COMBINING_ACCENT != 0) {
            deadAccent = code and KeyCharacterMap.COMBINING_ACCENT_MASK
            return true
        }
        if (code <= 0 || !Character.isValidCodePoint(code) || event.isMetaPressed) {
            return super.onKeyDown(keyCode, event)
        }
        val accent = deadAccent
        deadAccent = 0
        val combined = if (accent == 0) 0 else KeyEvent.getDeadChar(accent, code)
        val text = buildString {
            if (accent != 0 && combined == 0) appendCodePoint(accent)
            appendCodePoint(if (combined != 0) combined else code)
        }
        val withCtrl = applyModifierState(text, ModifierState(ctrl = event.isCtrlPressed && !altGr))
        onData(if (event.isAltPressed && !altGr) "\u001b$withCtrl" else withCtrl)
        return true
    }
}

/** The backing Editable is only the IME's provisional buffer; the PTY is the text store. */
internal class TerminalInputConnection(
    target: InputConnection,
    private val editable: () -> Editable?,
    private val isCurrent: () -> Boolean,
    private val onData: (String) -> Unit,
) : InputConnectionWrapper(target, false) {
    override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean =
        isCurrent() && super.setComposingText(text, newCursorPosition)

    override fun setComposingText(text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean =
        setComposingText(text, newCursorPosition)

    override fun setComposingRegion(start: Int, end: Int): Boolean =
        isCurrent() && super.setComposingRegion(start, end)

    override fun setComposingRegion(start: Int, end: Int, textAttribute: TextAttribute?): Boolean =
        setComposingRegion(start, end)

    override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean = commit(text?.toString().orEmpty())

    override fun commitText(text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean =
        commit(text.toString())

    override fun replaceText(start: Int, end: Int, text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean {
        val length = editable()?.length ?: 0
        return if (start in 0..length && end in 0..length) commit(text.toString()) else false
    }

    override fun sendKeyEvent(event: KeyEvent): Boolean = isCurrent() && super.sendKeyEvent(event)

    override fun performContextMenuAction(id: Int): Boolean = isCurrent() && super.performContextMenuAction(id)

    override fun finishComposingText(): Boolean = commit(editable()?.toString().orEmpty())

    override fun performEditorAction(editorAction: Int): Boolean {
        if (!isCurrent()) return false
        finishComposingText()
        onData("\r")
        return true
    }

    override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean =
        delete(beforeLength, afterLength) { super.deleteSurroundingText(beforeLength, afterLength) }

    override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean =
        delete(beforeLength, afterLength) { super.deleteSurroundingTextInCodePoints(beforeLength, afterLength) }

    private fun delete(before: Int, after: Int, editComposition: () -> Boolean): Boolean {
        if (!isCurrent()) return false
        if (!editable().isNullOrEmpty()) return editComposition()
        val data = "\u007f".repeat(before.coerceIn(0, 128)) + "\u001b[3~".repeat(after.coerceIn(0, 128))
        if (data.isNotEmpty()) onData(data)
        return true
    }

    private fun commit(text: String): Boolean {
        if (!isCurrent()) return false
        clearPendingText(editable())
        if (text.isNotEmpty()) onData(text.replace("\r\n", "\r").replace('\n', '\r'))
        return true
    }
}

private fun clearPendingText(text: Editable?) {
    if (text == null) return
    BaseInputConnection.removeComposingSpans(text)
    text.clear()
    Selection.setSelection(text, 0)
}

/** VT sequences for physical navigation keys, independent of the active IME. */
internal fun terminalSpecialKey(event: KeyEvent): String? {
    val modifier = 1 + (if (event.isShiftPressed) 1 else 0) + (if (event.isAltPressed) 2 else 0) +
        (if (event.isCtrlPressed) 4 else 0)
    fun cursor(code: String) = if (modifier == 1) "\u001b[$code" else "\u001b[1;$modifier$code"
    fun keypad(code: Int) = if (modifier == 1) "\u001b[$code~" else "\u001b[$code;$modifier~"
    fun alt(data: String) = if (event.isAltPressed) "\u001b$data" else data
    return when (event.keyCode) {
        KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> alt("\r")
        KeyEvent.KEYCODE_DEL -> alt("\u007f")
        KeyEvent.KEYCODE_FORWARD_DEL -> keypad(3)
        KeyEvent.KEYCODE_ESCAPE -> "\u001b"
        KeyEvent.KEYCODE_TAB -> if (event.isShiftPressed) "\u001b[Z" else alt("\t")
        KeyEvent.KEYCODE_DPAD_UP -> cursor("A")
        KeyEvent.KEYCODE_DPAD_DOWN -> cursor("B")
        KeyEvent.KEYCODE_DPAD_RIGHT -> cursor("C")
        KeyEvent.KEYCODE_DPAD_LEFT -> cursor("D")
        KeyEvent.KEYCODE_MOVE_HOME -> cursor("H")
        KeyEvent.KEYCODE_MOVE_END -> cursor("F")
        KeyEvent.KEYCODE_INSERT -> keypad(2)
        KeyEvent.KEYCODE_PAGE_UP -> keypad(5)
        KeyEvent.KEYCODE_PAGE_DOWN -> keypad(6)
        else -> null
    }
}
