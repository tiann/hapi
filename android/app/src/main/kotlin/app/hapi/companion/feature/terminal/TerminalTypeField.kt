package app.hapi.companion.feature.terminal

import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** DEL — the byte a terminal expects for Backspace. */
private const val DEL = '\u007f'

/** Printable pastes up to this many code points stay erasable; longer ones drop the buffer. */
private const val PASTE_SYNC_LIMIT = 200

/**
 * The IME/hardware-key typing target shared by the terminal screen's Direct
 * mode and the chat-embedded agent PTY panel. Everything the user commits
 * here goes straight to the PTY through [dispatch] — the caller's quick-key
 * dispatch, so the sticky Ctrl/Alt modifiers apply to typed keys too and are
 * consumed by the first send. Hardware keys (arrows, Backspace→DEL, Tab,
 * Enter, Ctrl/Alt+letter…) are intercepted via preview-key events and mapped
 * to terminal bytes by [hardwareKeySequence].
 *
 * The field RETAINS what was typed instead of clearing after every send: a
 * soft keyboard implements Backspace as `InputConnection.deleteSurroundingText`
 * (or an edit of the composing text), not as a KEYCODE_DEL key event, so on
 * an always-empty field the deletion has nothing to act on and nothing reaches
 * the PTY. With the text kept, every IME edit is diffed against the text the
 * PTY holds and translated into bytes: deletions become DEL, committed text
 * is sent as typed, and composing text only once the IME commits it (Gboard
 * rewrites the composing word on every keystroke). The PTY echoes what it
 * receives, so the retained text reads as the line being typed;
 * [TerminalTypeFieldState.syncAfterDispatch] drops it whenever a control key
 * (Enter, Ctrl+C, arrows, a multi-line paste…) makes the PTY's line state
 * unknowable again.
 *
 * [resetWhenDisabled]: a field that goes disabled because ITS PTY went away
 * (the user terminal: the PTY lives and dies with the socket) must forget the
 * line — a stale buffer would turn a later Backspace into bytes for a line
 * that is gone. A caller whose PTY outlives the field's enabled state (the
 * agent panel: one long-lived TUI per session, the viewer's socket dropping
 * does not touch its input line) passes false and resets the buffer itself
 * when the PTY really is gone.
 */
@Composable
internal fun TerminalTypeField(
    state: TerminalTypeFieldState,
    dispatch: (String) -> Unit,
    enabled: Boolean,
    label: String,
    placeholder: String,
    modifier: Modifier = Modifier,
    resetWhenDisabled: Boolean = true,
) {
    if (resetWhenDisabled) {
        LaunchedEffect(enabled) {
            if (!enabled) state.reset()
        }
    }
    OutlinedTextField(
        value = state.value,
        onValueChange = { fresh ->
            val delta = state.onImeEdit(fresh)
            if (delta != null) dispatch(delta)
        },
        placeholder = { Text(placeholder) },
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .semantics { contentDescription = label }
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                // Consume on DOWN only — the matching UP is a no-op.
                if (native.action != AndroidKeyEvent.ACTION_DOWN) return@onPreviewKeyEvent false
                // While the IME has an unsent draft, hardware keys belong to
                // the text field: the draft was never sent, so Backspace has to
                // edit it and Enter should commit it — not reach the PTY.
                if (state.hasPendingDraft) return@onPreviewKeyEvent false
                val sequence = hardwareKeySequence(
                    TerminalKeyEvent(
                        keyCode = native.keyCode,
                        ctrl = native.isCtrlPressed,
                        alt = native.isAltPressed,
                        shift = native.isShiftPressed,
                    ),
                )
                if (sequence == null) {
                    false
                } else {
                    dispatch(sequence)
                    state.syncAfterDispatch(sequence, typed = false)
                    true
                }
            },
        enabled = enabled,
        singleLine = true,
        textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
        // No autocorrect: a terminal must not have its words rewritten, and
        // IMEs that compose every word (suggestions on) would otherwise hold
        // each keystroke back until the word is committed.
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send, autoCorrect = false),
        keyboardActions = KeyboardActions(onSend = {
            // A hardware Enter while the IME still holds a draft lands here
            // (the text field owns the key): the draft must not end up after
            // the CR on the PTY, so send it first — the IME's later commit of
            // the same text is then a no-op.
            state.takePendingDraft()?.let(dispatch)
            dispatch("\r")
            state.syncAfterDispatch("\r", typed = false)
        }),
    )
}

/**
 * State of a [TerminalTypeField]: the text the field shows plus the part of
 * the line the PTY actually holds ([sentText] — what DEL bytes can take
 * back). The two differ while the IME is composing: the composing text is the
 * IME's draft, rewritten at will until committed, so it is held back and sent
 * once. Every edit is diffed against [sentText], never against the previous
 * field text — an IME that re-marks already-sent text as its composing region
 * (LatinIME and Gboard do this after an input restart) then changes nothing,
 * instead of looking like a deletion. All of this is pure and JVM-tested.
 */
@Stable
internal class TerminalTypeFieldState(initial: TextFieldValue = TextFieldValue()) {

    var value: TextFieldValue by mutableStateOf(initial)
        private set

    /** The line the PTY holds from this field (the field text minus any unsent draft). */
    private var sentText: String = initial.text

    /**
     * The text the field showed when [reset] last dropped the line, until the
     * next edit. Compose's text field re-publishes the text it was last
     * composed with when it is removed while focused (`TextFieldDelegate.onBlur`
     * → `LegacyTextFieldState.onValueChange`), so a reset that removes the
     * field in the same frame — the agent panel's gate closing — would be
     * undone by that echo. An edit that re-presents exactly this line is that
     * echo, not the user: ignored once.
     */
    private var discardedLine: String? = null

    /**
     * True while the IME has a draft that was not sent yet: the composing text
     * differs from what the PTY holds. Hardware keys must then go to the text
     * field (Backspace edits the draft, Enter commits it) instead of the PTY.
     * A composing region that only covers already-sent text is not a draft.
     */
    val hasPendingDraft: Boolean
        get() = value.composition != null && value.text != sentText

    /**
     * Applies an IME edit and returns the terminal bytes it translates to, or
     * null when nothing new reaches the PTY. The caret is kept at the end
     * while nothing is being composed: the PTY's cursor sits after the last
     * byte sent, so a caret in the middle of the retained line would promise
     * an edit position the terminal does not have.
     */
    fun onImeEdit(fresh: TextFieldValue): String? {
        if (discardedLine != null) {
            val echo = fresh.text == discardedLine && fresh.composition == null
            discardedLine = null
            if (echo) return null
        }
        value = if (fresh.composition == null) {
            fresh.copy(selection = TextRange(fresh.text.length))
        } else {
            fresh
        }
        val edit = directTypeEdit(sentText, fresh) ?: return null
        sentText = edit.sentAfter
        return edit.bytes
    }

    /**
     * Call after [sequence] went out through the caller's dispatch.
     *
     * - [typed]: the bytes came from [onImeEdit], so the bookkeeping already
     *   reflects them — except that a sticky modifier may have turned the typed
     *   text into a control sequence (Ctrl+C discards the PTY's line), which
     *   drops the buffer.
     * - otherwise (quick keys, paste, hardware keys): DEL trims the character
     *   the PTY just erased, any other control byte makes the line state
     *   unknowable and drops the buffer, and a short printable paste is
     *   appended (the PTY echoes it, so Backspace can take it back).
     */
    fun syncAfterDispatch(sequence: String, typed: Boolean) {
        if (sequence.isEmpty()) return
        val allDeletes = sequence.all { it == DEL }
        when {
            allDeletes && typed -> Unit
            allDeletes -> trimEnd(sequence.codePointCount(0, sequence.length))
            isControlSequence(sequence) -> reset()
            typed -> Unit
            sequence.codePointCount(0, sequence.length) > PASTE_SYNC_LIMIT -> reset()
            else -> append(sequence)
        }
    }

    /**
     * Sends an IME draft that is still pending ([hasPendingDraft]) ahead of a
     * control key, and returns its bytes (null when nothing is pending). The
     * IME's eventual commit of that text changes nothing afterwards.
     */
    fun takePendingDraft(): String? {
        if (!hasPendingDraft) return null
        val edit = directTypeEdit(sentText, value.copy(composition = null)) ?: return null
        sentText = edit.sentAfter
        return edit.bytes.ifEmpty { null }
    }

    /** Forgets the line (the PTY line it stood for is gone). */
    fun reset() {
        discardedLine = value.text.ifEmpty { null }
        value = TextFieldValue()
        sentText = ""
    }

    private fun trimEnd(codePoints: Int) {
        val text = value.text
        var end = text.length
        var remaining = codePoints
        while (end > 0 && remaining > 0) {
            end--
            if (end > 0 && Character.isLowSurrogate(text[end]) && Character.isHighSurrogate(text[end - 1])) end--
            remaining--
        }
        val removed = text.length - end
        val composition = value.composition
        // A composing region over the erased text shrinks with it.
        value = TextFieldValue(
            text = text.substring(0, end),
            selection = TextRange(end),
            composition = composition?.let { range ->
                val start = (range.min - removed).coerceAtLeast(0)
                val stop = (range.max - removed).coerceAtLeast(0)
                if (start < stop) TextRange(start, stop) else null
            },
        )
        sentText = sentText.substring(0, (sentText.length - removed).coerceAtLeast(0))
    }

    private fun append(sequence: String) {
        val text = value.text + sequence
        value = TextFieldValue(text, TextRange(text.length))
        sentText += sequence
    }

    companion object {
        /**
         * Survives rotation. Only the text is kept: an IME composition never
         * outlives the IME session, and the caret is at the end of the line.
         */
        val Saver: Saver<TerminalTypeFieldState, Any> = listSaver(
            save = { listOf(it.value.text) },
            restore = { TerminalTypeFieldState(TextFieldValue(it[0] as String)) },
        )
    }
}

@Composable
internal fun rememberTerminalTypeFieldState(): TerminalTypeFieldState =
    rememberSaveable(saver = TerminalTypeFieldState.Saver) { TerminalTypeFieldState() }

/** One translation of an IME edit into terminal bytes, plus the line the PTY holds afterwards. */
internal data class TypedEdit(val bytes: String, val sentAfter: String)

/**
 * Terminal bytes for one IME edit, given the text the PTY holds ([sent]) —
 * or null when the edit reaches nothing new. The two texts are diffed by
 * their common prefix/suffix: a deletion becomes exactly as many DEL bytes as
 * were removed (code points, so a surrogate pair is one keystroke); an
 * insertion is sent verbatim with newlines normalized to CR, except the part
 * inside the composing region, which is the IME's draft and is held back
 * until committed; a replacement is the deletion followed by the insertion,
 * like the keystrokes it stands for.
 */
internal fun directTypeEdit(sent: String, fresh: TextFieldValue): TypedEdit? {
    val text = fresh.text
    var prefix = 0
    while (prefix < sent.length && prefix < text.length && sent[prefix] == text[prefix]) prefix++
    var suffix = 0
    while (
        suffix < sent.length - prefix && suffix < text.length - prefix &&
        sent[sent.length - 1 - suffix] == text[text.length - 1 - suffix]
    ) {
        suffix++
    }
    val deleted = sent.substring(prefix, sent.length - suffix)
    var inserted = text.substring(prefix, text.length - suffix)
    if (deleted.isEmpty() && inserted.isEmpty()) return null
    val composition = fresh.composition
    if (composition != null && inserted.isNotEmpty()) {
        // The draft starts where the composing region does; only text before
        // it is committed. (Composing regions sit at the caret — the end of
        // the line — so the region never splits an insertion.)
        val visible = (composition.min - prefix).coerceIn(0, inserted.length)
        inserted = inserted.substring(0, visible)
    }
    val deletes = DEL.toString().repeat(deleted.codePointCount(0, deleted.length))
    if (deletes.isEmpty() && inserted.isEmpty()) return null
    return TypedEdit(
        bytes = deletes + inserted.replace("\n", "\r"),
        sentAfter = sent.substring(0, prefix) + inserted + sent.substring(sent.length - suffix),
    )
}

private fun isControlSequence(sequence: String): Boolean =
    sequence.any { it.code < 0x20 || it == DEL }


