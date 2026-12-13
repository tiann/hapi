package app.hapi.companion.feature.chat.composer

import android.content.ClipData
import android.content.ClipboardManager
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.Typeface
import android.os.Build
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.TextWatcher
import android.text.style.ReplacementSpan
import android.util.TypedValue
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.InputMethodManager
import android.view.inputmethod.TextAttribute
import android.widget.EditText
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.copyText
import androidx.compose.ui.semantics.cutText
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.editableText
import androidx.compose.ui.semantics.focused
import androidx.compose.ui.semantics.insertTextAtCursor
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.pasteText
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setSelection
import androidx.compose.ui.semantics.setText
import androidx.compose.ui.semantics.textSelectionRange
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextRange
import app.hapi.companion.ui.theme.hapiTokens
import kotlin.math.ceil

/** Lets a suggestion accept the VM's new document immediately, rather than waiting for StateFlow's UI echo. */
internal class AtomicMentionInputHandle {
    internal var field: AtomicMentionEditText? = null

    fun adopt(value: ComposerInputValue?) {
        if (value != null) field?.adopt(value)
    }

    fun flushForSend() { field?.flushForSend() }
}

/**
 * The platform editor works in the *same* UTF-16 mirror as the segments. A ReplacementSpan paints
 * each atom as an inline pill but does not add any Editable characters. This is important for
 * composing regions, deleteSurroundingText, reversed selections, Android's edit menu and hard keys.
 * In contrast, a display-string diff cannot distinguish deletion of adjacent same-glyph atoms,
 * and feeding an expanded title to an IME changes every subsequent range.
 */
@Composable
internal fun AtomicMentionInput(
    value: ComposerInputValue,
    onValueChange: (ComposerInputValue) -> Unit,
    handle: AtomicMentionInputHandle,
    enabled: Boolean,
    sendOnEnter: Boolean,
    canSend: Boolean,
    onSend: () -> Unit,
    onPasteAttachment: (() -> Boolean)?,
    focusRequest: Long,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    /**
     * Lines the field grows through before it scrolls its own text. Six is the
     * composer card's ceiling; the expanded editor takes the window's
     * (`HappyComposer`'s `h-full flex-1 overflow-y-auto` textarea) by passing
     * [Int.MAX_VALUE] with [fillHeight].
     */
    maxLines: Int = 6,
    /** Take the room the caller gave (the expanded editor): the field fills it and scrolls. */
    fillHeight: Boolean = false,
    /** Escape while the field has the key: return true when it was spent (closes the expanded strip). */
    onEscape: (() -> Boolean)? = null,
    decoration: @Composable () -> Unit = {},
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val style = MaterialTheme.typography.bodyLarge
    val textColor = MaterialTheme.colorScheme.onSurface.toArgb()
    val chipColors = MentionChipColors(MaterialTheme.hapiTokens.subtleBg.toArgb(), MaterialTheme.hapiTokens.link.toArgb())
    val fontSize = with(density) { style.fontSize.toPx() }
    val lineHeight = with(density) { style.lineHeight.toPx() }
    val latestChange by rememberUpdatedState(onValueChange)
    val latestSend by rememberUpdatedState(onSend)
    var live by remember { mutableStateOf(value) }
    var hasFocus by remember { mutableStateOf(false) }
    var handledFocusRequest by remember { mutableStateOf(focusRequest) }

    fun requestFocus(): Boolean {
        val field = handle.field ?: return false
        if (!field.isEnabled) return false
        field.requestFocus()
        context.getSystemService(InputMethodManager::class.java)?.showSoftInput(field, InputMethodManager.SHOW_IMPLICIT)
        return true
    }

    LaunchedEffect(focusRequest) {
        // Returning from another surface must not replay an already handled intent.
        if (focusRequest != handledFocusRequest) {
            handledFocusRequest = focusRequest
            requestFocus()
        }
    }

    Box(modifier.semantics {
                // Keep the composer's editable/focus semantics for the surrounding Compose UI.
                // The native view itself supplies Android accessibility and the IME connection.
                focused = hasFocus
                editableText = AnnotatedString(ComposerSegments.display(live.edit.segments))
                textSelectionRange = TextRange(
                    ComposerSegments.displayOffset(live.edit.segments, live.selectionStart),
                    ComposerSegments.displayOffset(live.edit.segments, live.selectionEnd),
                )
                onClick { requestFocus() }
                if (enabled) {
                    setText { text -> handle.field?.replaceForAccessibility(text.text, all = true) != null }
                    insertTextAtCursor { text -> handle.field?.replaceForAccessibility(text.text, all = false) != null }
                    setSelection { start, end, relativeToOriginalText ->
                        val field = handle.field
                        if (field == null) false else {
                            val segments = field.currentValue.edit.segments
                            val range = if (relativeToOriginalText) ComposerSelection(start, end)
                            else ComposerSegments.mirrorSelection(segments, start, end)
                            field.select(range)
                            true
                        }
                    }
                    copyText { handle.field?.onTextContextMenuItem(android.R.id.copy) == true }
                    cutText { handle.field?.onTextContextMenuItem(android.R.id.cut) == true }
                    pasteText { handle.field?.onTextContextMenuItem(android.R.id.paste) == true }
                } else disabled()
            }) {
        if (live.mirror.isEmpty()) decoration()
        androidx.compose.ui.viewinterop.AndroidView(
            modifier = Modifier.fillMaxWidth().then(if (fillHeight) Modifier.fillMaxHeight() else Modifier),
            factory = { ctx ->
                AtomicMentionEditText(ctx).also { field ->
                    handle.field = field
                    field.onValueChange = { next -> live = next; latestChange(next) }
                    field.onAdopted = { live = it }
                    field.onFocusChangeListener = View.OnFocusChangeListener { _, focused -> hasFocus = focused }
                    field.adopt(value)
                }
            },
            update = { field ->
                field.isEnabled = enabled
                if (field.maxLines != maxLines) field.maxLines = maxLines
                field.onEscape = onEscape
                field.onSend = { if (canSend) latestSend() }
                field.onPasteAttachment = onPasteAttachment
                field.setEnterBehavior(sendOnEnter)
                field.setAppearance(textColor, fontSize, lineHeight, chipColors)
                // A transparent native hint supplies an accessible name; the existing Compose
                // placeholder above retains its independent font sizing and layout.
                if (field.hint?.toString() != placeholder) field.hint = placeholder
                field.adopt(value)
            },
            onRelease = { field ->
                field.flushForSend()
                field.onValueChange = {}
                field.onAdopted = {}
                field.onEscape = null
                field.onFocusChangeListener = null
                if (handle.field == field) handle.field = null
            },
        )
    }
}

internal data class MentionChipColors(val background: Int, val foreground: Int)

/** A single raw U+FFFC owns this ReplacementSpan. Its metadata is never recovered from its label. */
private class SessionMentionSpan(
    private val segment: ComposerSegment.Session,
    private val colors: () -> MentionChipColors,
    private val maxWidth: () -> Float,
    private val density: Float,
) : ReplacementSpan() {
    private val label = "@${segment.title}"
    private val margin = 1f * density
    private val padding = 5f * density
    private val verticalPadding = 1f * density

    init {
        if (Build.VERSION.SDK_INT >= 30) setContentDescription(label)
    }

    private fun chipPaint(paint: Paint) = TextPaint(paint).apply {
        textSize = paint.textSize * 0.95f
        typeface = Typeface.create(paint.typeface, Typeface.NORMAL)
    }

    private fun visibleLabel(paint: TextPaint): String = TextUtils.ellipsize(
        label, paint, (maxWidth() - 2 * (margin + padding)).coerceAtLeast(1f), TextUtils.TruncateAt.END,
    ).toString()

    override fun getSize(paint: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?): Int {
        val ink = chipPaint(paint)
        val metrics = ink.fontMetricsInt
        val pad = ceil(verticalPadding).toInt()
        if (fm != null) {
            fm.ascent = minOf(fm.ascent, metrics.ascent - pad)
            fm.top = minOf(fm.top, fm.ascent)
            fm.descent = maxOf(fm.descent, metrics.descent + pad)
            fm.bottom = maxOf(fm.bottom, fm.descent)
        }
        return ceil(ink.measureText(visibleLabel(ink)) + 2 * (margin + padding)).toInt()
    }

    override fun draw(canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float, top: Int, y: Int, bottom: Int, paint: Paint) {
        val ink = chipPaint(paint)
        val shown = visibleLabel(ink)
        val width = ceil(ink.measureText(shown) + 2 * (margin + padding))
        val metrics = ink.fontMetrics
        val palette = colors()
        ink.color = palette.background
        canvas.drawRoundRect(x + margin, y + metrics.ascent - verticalPadding, x + width - margin,
            y + metrics.descent + verticalPadding, 5f * density, 5f * density, ink)
        ink.color = palette.foreground
        canvas.drawText(shown, x + margin + padding, y.toFloat(), ink)
    }
}

// `AppCompatCustomView` wants an AppCompat subclass. This one drives the platform IME, selection and span APIs
// directly and is only ever inflated inside a Compose `AndroidView` under a Material3 theme — there is no AppCompat
// inflater in that path, and an `AppCompatEditText` here would add an inflation dependency without changing behaviour
// (2026-12-12, first run of the android gate: ten lint errors that had never been read).
@SuppressLint("AppCompatCustomView")
internal class AtomicMentionEditText(context: Context) : EditText(context) {
    var onValueChange: (ComposerInputValue) -> Unit = {}
    var onAdopted: (ComposerInputValue) -> Unit = {}
    var onSend: () -> Unit = {}
    var onPasteAttachment: (() -> Boolean)? = null
    /** Escape pressed on a hardware keyboard; true when the host spent it. */
    var onEscape: (() -> Boolean)? = null

    private var document = ComposerInputValue(ComposerSegments.fromSerialized(""), generation = Long.MIN_VALUE)
    private var lastExternal: ComposerInputValue? = null
    private var lastEmitted = document
    private val history = ComposerUndoHistory()
    private var applying = false
    private var changingText = false
    private var ready = false
    private var beforeTextEdit: ComposerEdit? = null
    private var transactionDepth = 0
    private var transactionBefore: ComposerEdit? = null
    private var transactionRecorded = false
    private var compositionBefore: ComposerEdit? = null
    private var compositionRecorded = false
    private var inputGeneration = 0
    private var sendOnEnter = false
    private var chipColors = MentionChipColors(0xFFE0E0E0.toInt(), 0xFF3355AA.toInt())
    private var chipMaxWidth = 256f * resources.displayMetrics.density
    private val consumedKeyDown = mutableSetOf<Int>()

    val currentValue: ComposerInputValue
        get() = document.copy(edit = document.edit.copy(selection = liveSelection()), composing = isComposing())

    init {
        background = null
        setPadding(0, 0, 0, 0)
        includeFontPadding = false
        setSingleLine(false)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        setHorizontallyScrolling(false)
        minLines = 1
        maxLines = 6
        importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        setHintTextColor(android.graphics.Color.TRANSPARENT)
        imeOptions = EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_EXTRACT_UI
        setOnEditorActionListener { _, action, _ ->
            if (action != EditorInfo.IME_ACTION_SEND) false else {
                finishComposition()
                publish(force = true)
                onSend()
                true
            }
        }
        // The only source of a chip is a segment, never a pasted/typed replacement glyph. Keep
        // lengths (and IME annotations) intact for any stray literal glyph supplied by the IME.
        filters = arrayOf(InputFilter { source, start, end, _, _, _ ->
            if (applying || (start until end).none { source[it] == COMPOSER_MENTION_MIRROR_CHAR }) null else {
                SpannableStringBuilder(source.subSequence(start, end)).apply {
                    for (index in indices.reversed()) if (get(index) == COMPOSER_MENTION_MIRROR_CHAR) replace(index, index + 1, "\uFFFD")
                }
            }
        })
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {
                if (applying) return
                changingText = true
                beforeTextEdit = currentValue.edit
            }

            override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {
                if (applying) return
                val old = beforeTextEdit ?: document.edit
                // Android describes the actual mutation even when the characters compare equal.
                // In particular, deleting the first of two U+FFFCs must not retain its id.
                val next = ComposerSegments.replaceText(old.segments, start, start + before, s.subSequence(start, start + count).toString())
                if (next.segments != old.segments) recordNativeEdit(old)
                document = document.copy(edit = next)
            }

            override fun afterTextChanged(s: Editable) {
                if (applying) return
                // Only reset our rendering spans. Android's composing/selection spans stay intact.
                renderSpans(s)
                beforeTextEdit = null
                changingText = false
                publish()
            }
        })
        ready = true
    }

    fun setAppearance(textArgb: Int, sizePx: Float, lineHeightPx: Float, colors: MentionChipColors) {
        if (currentTextColor != textArgb) setTextColor(textArgb)
        if (textSize != sizePx) setTextSize(TypedValue.COMPLEX_UNIT_PX, sizePx)
        val lineExtra = (lineHeightPx - paint.fontMetricsInt.run { descent - ascent }).coerceAtLeast(0f)
        if (lineSpacingExtra != lineExtra) setLineSpacing(lineExtra, 1f)
        if (chipColors != colors) {
            chipColors = colors
            invalidate()
        }
    }

    fun setEnterBehavior(send: Boolean) {
        if (sendOnEnter == send) return
        sendOnEnter = send
        imeOptions = (if (send) EditorInfo.IME_ACTION_SEND else EditorInfo.IME_ACTION_NONE) or EditorInfo.IME_FLAG_NO_EXTRACT_UI
        if (hasFocus()) restartInput()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        chipMaxWidth = minOf(256f * resources.displayMetrics.density, (width - paddingLeft - paddingRight).toFloat().coerceAtLeast(1f))
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }

    /** Adopt an external edit, but never cancel composition or move selection for an input echo. */
    fun adopt(value: ComposerInputValue) {
        if (value.generation >= 0 && value.generation <= document.generation) return
        if (value.generation < 0 && lastExternal == value) return
        val previous = currentValue.edit
        if (lastExternal == null || value.historyGeneration != document.historyGeneration || value.generation < 0) {
            history.clear()
        } else if (previous.segments != value.edit.segments) {
            history.record(previous)
        }
        lastExternal = value
        writeDocument(value)
        lastEmitted = currentValue
        onAdopted(lastEmitted)
    }

    private fun renderSpans(editable: Editable) {
        editable.getSpans(0, editable.length, SessionMentionSpan::class.java).forEach(editable::removeSpan)
        var offset = 0
        for (segment in document.edit.segments) {
            if (segment is ComposerSegment.Session) {
                editable.setSpan(SessionMentionSpan(segment, { chipColors }, { chipMaxWidth }, resources.displayMetrics.density),
                    offset, offset + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            offset += ComposerSegments.mirrorLength(segment)
        }
    }

    private fun writeDocument(value: ComposerInputValue) {
        applying = true
        try {
            endCompositionRun()
            document = value.copy(composing = false)
            setText(value.mirror, BufferType.EDITABLE)
            renderSpans(editableText)
            select(value.edit.selection)
        } finally {
            applying = false
        }
        // Only programmatic replacements reset the IME's mirror. Ordinary native edits need no restart.
        restartInput()
    }

    private fun restartInput() {
        inputGeneration++
        transactionDepth = 0
        transactionBefore = null
        transactionRecorded = false
        if (hasFocus()) context.getSystemService(InputMethodManager::class.java)?.restartInput(this)
    }

    private fun liveSelection(): ComposerSelection {
        val length = document.mirror.length
        val start = selectionStart.takeIf { it >= 0 } ?: length
        val end = selectionEnd.takeIf { it >= 0 } ?: start
        return ComposerSelection(start, end).clamp(length)
    }

    fun select(range: ComposerSelection) {
        val selected = range.clamp(length())
        setSelection(selected.start, selected.end)
    }

    private fun isComposing(): Boolean = BaseInputConnection.getComposingSpanStart(editableText) >= 0 &&
        BaseInputConnection.getComposingSpanEnd(editableText) >= 0

    private fun publish(force: Boolean = false) {
        if (!ready || applying || changingText || !force && transactionDepth != 0) return
        val next = currentValue
        document = next
        if (next != lastEmitted) {
            lastEmitted = next
            onValueChange(next)
        }
    }

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
        super.onSelectionChanged(selStart, selEnd)
        if (ready) publish()
    }

    override fun onFocusChanged(focused: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        super.onFocusChanged(focused, direction, previouslyFocusedRect)
        if (ready && !focused) {
            flushForSend()
            restartInput()
        }
    }

    fun flushForSend() {
        finishComposition()
        publish(force = true)
    }

    private fun beginTransaction() {
        if (transactionDepth++ == 0) {
            transactionBefore = currentValue.edit
            transactionRecorded = false
        }
    }

    private fun endTransaction() {
        if (transactionDepth > 0) transactionDepth--
        if (transactionDepth == 0) {
            transactionBefore = null
            transactionRecorded = false
            publish()
        }
    }

    private inline fun <T> transaction(block: () -> T): T {
        beginTransaction()
        return try { block() } finally { endTransaction() }
    }

    private fun beginCompositionRun() {
        if (compositionBefore == null) {
            compositionBefore = transactionBefore ?: currentValue.edit
            compositionRecorded = false
        }
    }

    private fun endCompositionRun() {
        compositionBefore = null
        compositionRecorded = false
    }

    private fun finishComposition() {
        BaseInputConnection.removeComposingSpans(editableText)
        endCompositionRun()
        publish()
    }

    private fun recordNativeEdit(before: ComposerEdit) {
        val composition = compositionBefore
        when {
            composition != null -> if (!compositionRecorded) {
                history.record(composition)
                compositionRecorded = true
                transactionRecorded = true
            }
            transactionDepth != 0 -> if (!transactionRecorded) {
                history.record(transactionBefore ?: before)
                transactionRecorded = true
            }
            else -> history.record(before)
        }
    }

    /** Explicit composer operations (paste, cut, undo) edit real mirror ranges and save segment snapshots. */
    private fun applyEdit(next: ComposerEdit, record: Boolean = true) {
        val before = currentValue.edit
        if (next.segments == before.segments && next.selection == before.selection) return
        if (record && next.segments != before.segments) history.record(before)
        writeDocument(document.copy(edit = next))
        publish()
    }

    fun replaceForAccessibility(text: String, all: Boolean) {
        val old = currentValue.edit
        val range = if (all) ComposerSelection(0, old.mirror.length) else old.selection
        applyEdit(ComposerSegments.replace(old.segments, range, listOf(ComposerSegments.plain(text))))
    }

    private fun applyHistory(redo: Boolean) {
        val old = currentValue.edit
        val next = if (redo) history.redo(old) else history.undo(old)
        if (next != null) applyEdit(next, record = false)
    }

    override fun onTextContextMenuItem(id: Int): Boolean {
        if (!isEnabled) return false
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        when (id) {
            android.R.id.copy, android.R.id.cut -> {
                val edit = currentValue.edit
                val text = ComposerSegments.serializeSelection(edit) ?: return true
                if (clipboard == null) return false
                clipboard.setPrimaryClip(ClipData.newPlainText(null, text))
                if (id == android.R.id.cut) applyEdit(ComposerSegments.replace(edit.segments, edit.selection, emptyList()))
                return true
            }
            android.R.id.paste, android.R.id.pasteAsPlainText -> {
                // Existing content-URI-to-attachment policy wins. A file paste changes no text.
                if (onPasteAttachment?.invoke() == true) return true
                val clip = clipboard?.primaryClip ?: return true
                val text = (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).text?.toString() }.joinToString("\n")
                if (text.isNotEmpty()) applyEdit(ComposerSegments.paste(currentValue.edit, text))
                return true
            }
            android.R.id.undo -> { applyHistory(redo = false); return true }
            android.R.id.redo -> { applyHistory(redo = true); return true }
            else -> return super.onTextContextMenuItem(id)
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean = transaction {
        if (!isEnabled) return@transaction false
        // Escape belongs to whoever put this field on screen — the expanded
        // composer closes on it, as the web's `keydown` handler does.
        if (keyCode == KeyEvent.KEYCODE_ESCAPE && onEscape?.invoke() == true) {
            consumedKeyDown += keyCode
            return@transaction true
        }
        val command = (event.isCtrlPressed || event.isMetaPressed) && !event.isAltPressed
        val menu = when {
            keyCode == KeyEvent.KEYCODE_COPY || command && keyCode == KeyEvent.KEYCODE_C -> android.R.id.copy
            keyCode == KeyEvent.KEYCODE_CUT || command && keyCode == KeyEvent.KEYCODE_X -> android.R.id.cut
            keyCode == KeyEvent.KEYCODE_PASTE || command && keyCode == KeyEvent.KEYCODE_V -> android.R.id.paste
            command && keyCode == KeyEvent.KEYCODE_Z -> if (event.isShiftPressed) android.R.id.redo else android.R.id.undo
            command && keyCode == KeyEvent.KEYCODE_Y -> android.R.id.redo
            else -> null
        }
        if (menu != null) {
            consumedKeyDown += keyCode
            return@transaction onTextContextMenuItem(menu)
        }
        if (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) {
            if (command || sendOnEnter && !event.isShiftPressed && !event.isAltPressed) {
                consumedKeyDown += keyCode
                // Neither a composing key event nor a repeat should dispatch an extra message.
                if (!isComposing() && event.repeatCount == 0) {
                    publish(force = true)
                    onSend()
                }
                return@transaction true
            }
        }
        // For adjacent atoms or a selection covering atoms, one hard delete removes exactly that
        // range, irrespective of equal placeholder characters. Let Android handle normal prose
        // (including its grapheme/word-delete and dead-key behavior).
        if (!command && !event.isAltPressed && !isComposing() &&
            (keyCode == KeyEvent.KEYCODE_DEL || keyCode == KeyEvent.KEYCODE_FORWARD_DEL)) {
            val edit = currentValue.edit
            val selection = edit.selection
            val range = if (!selection.collapsed) selection else {
                val offset = selection.start - if (keyCode == KeyEvent.KEYCODE_DEL) 1 else 0
                ComposerSelection(offset, offset + 1).clamp(edit.mirror.length)
            }
            if (ComposerSegments.hasAtomIn(edit.segments, range)) {
                consumedKeyDown += keyCode
                applyEdit(ComposerSegments.replace(edit.segments, range, emptyList()))
                return@transaction true
            }
        }
        super.onKeyDown(keyCode, event)
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean =
        if (consumedKeyDown.remove(keyCode)) true else super.onKeyUp(keyCode, event)

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        val target = super.onCreateInputConnection(outAttrs) ?: return null
        if (sendOnEnter) {
            // TextView adds NO_ENTER_ACTION for multiline input. The user's Send setting
            // deliberately replaces that enter key with the IME's send action.
            outAttrs.imeOptions = (outAttrs.imeOptions and EditorInfo.IME_FLAG_NO_ENTER_ACTION.inv() and
                EditorInfo.IME_MASK_ACTION.inv()) or EditorInfo.IME_ACTION_SEND
        }
        if (transactionDepth != 0) {
            transactionDepth = 0
            transactionBefore = null
            transactionRecorded = false
            publish(force = true)
        }
        val generation = ++inputGeneration
        return object : InputConnectionWrapper(target, false) {
            private fun current() = isEnabled && generation == inputGeneration
            private var batches = 0

            override fun beginBatchEdit(): Boolean {
                if (!current()) return false
                beginTransaction()
                val accepted = super.beginBatchEdit()
                if (accepted) batches++ else endTransaction()
                return accepted
            }

            override fun endBatchEdit(): Boolean {
                if (batches == 0 || !current()) return false
                batches--
                return try { super.endBatchEdit() } finally { endTransaction() }
            }

            override fun closeConnection() {
                val wasCurrent = current()
                try { super.closeConnection() } finally {
                    if (wasCurrent && generation == inputGeneration) {
                        transactionDepth = 0
                        transactionBefore = null
                        transactionRecorded = false
                        endCompositionRun()
                        publish(force = true)
                        inputGeneration++
                    }
                }
            }

            private inline fun edit(block: () -> Boolean): Boolean = current() && transaction(block)

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean = edit {
                beginCompositionRun()
                val result = super.setComposingText(text, newCursorPosition)
                if (!isComposing()) endCompositionRun()
                result
            }

            override fun setComposingText(text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean =
                setComposingText(text, newCursorPosition)

            override fun setComposingRegion(start: Int, end: Int): Boolean = edit {
                // Prediction may mark nearby prose as composing, but an existing atom is not an
                // editable word. A real selected atom can still be replaced by committed text.
                if (ComposerSegments.hasAtomIn(document.edit.segments, ComposerSelection(start, end).clamp(document.mirror.length))) {
                    val result = super.finishComposingText()
                    endCompositionRun()
                    result
                } else {
                    beginCompositionRun()
                    val result = super.setComposingRegion(start, end)
                    if (!isComposing()) endCompositionRun()
                    result
                }
            }

            override fun setComposingRegion(start: Int, end: Int, textAttribute: TextAttribute?): Boolean = setComposingRegion(start, end)

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean = edit {
                val result = super.commitText(text, newCursorPosition)
                endCompositionRun()
                result
            }

            override fun commitText(text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean =
                commitText(text, newCursorPosition)

            override fun finishComposingText(): Boolean = edit {
                val result = super.finishComposingText()
                endCompositionRun()
                result
            }

            override fun replaceText(start: Int, end: Int, text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean = edit {
                val result = if (Build.VERSION.SDK_INT >= 34) super.replaceText(start, end, text, newCursorPosition, textAttribute) else false
                endCompositionRun()
                result
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean = edit {
                super.deleteSurroundingText(beforeLength, afterLength)
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean = edit {
                super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
            }

            override fun setSelection(start: Int, end: Int): Boolean = edit { super.setSelection(start, end) }
            override fun sendKeyEvent(event: KeyEvent): Boolean = current() && super.sendKeyEvent(event)
            override fun performContextMenuAction(id: Int): Boolean = current() && onTextContextMenuItem(id)
            override fun performEditorAction(editorAction: Int): Boolean = current() && super.performEditorAction(editorAction)
        }
    }
}
