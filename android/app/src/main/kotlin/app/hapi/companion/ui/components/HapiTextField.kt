package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The web's three input heights: a dialog's form field (`py-2.5`, 46px, 16px text), the small one of the machines page and the create form's worktree name (`px-2 py-1`, 30px, 14px text), and the create form's directory (`p-2`, 38px, 14px text).
 */
enum class HapiTextFieldSize { Field, Compact, Roomy, Small }

/**
 * The web's text input — `pl-3 pr-12 py-2.5 text-base` in a dialog's form,
 * `px-2 py-1 text-sm` on the machines page: 8px corners and a hairline — the
 * border color until it has the focus, the link color after — at 60% while
 * disabled. Done on the keyboard calls [onDone]; Escape, [onEscape]; losing
 * the focus, [onFocusLost] (the web's `onBlur`, which is how a rename saves
 * when the operator simply taps away). [tag] names the box to tests (the field
 * in it is `"$tag-input"`), [label] to accessibility services.
 *
 * [onFocusLost] is told apart from a field that is simply going away: clearing
 * focus because the page unmounts the editor (Escape, back, a save that landed)
 * is not the operator leaving the field, and a caller that closes its editor
 * must ignore that last report — see `MachineRow`, which saves on blur only
 * while the editor is still open.
 *
 * How it shows the focus is the web's three ways: the machines page turns its
 * hairline into the link color; a dialog's form field ([focusRing]) keeps a
 * transparent hairline inside a 2px ring in the button color (`focus:ring-2
 * focus:ring-[var(--app-button)] focus:border-transparent`); the create form's
 * fields ([focusRing] with [ringKeepsBorder]) keep their hairline inside a 2px
 * ring in the link color (`focus:ring-2 focus:ring-[var(--app-link)]`). The
 * corners are the web's 8px unless the page's own are other ([cornerRadius]);
 * [keyboardOptions] is the page's own too (a path is typed as it is: the create
 * form's fields turn the keyboard's capitals and corrections off).
 */
@Composable
fun HapiTextField(
    value: String,
    onValueChange: (String) -> Unit,
    enabled: Boolean,
    placeholder: String,
    label: String,
    tag: String,
    onDone: () -> Unit,
    onEscape: () -> Unit,
    modifier: Modifier = Modifier,
    /**
     * The field lost the focus the operator gave it (the web's `onBlur`); null
     * for fields that only act on Done and Escape. Called after the field's own
     * focus bookkeeping, so a caller may close the editor from here.
     */
    onFocusLost: (() -> Unit)? = null,
    maxLength: Int = Int.MAX_VALUE,
    autoFocus: Boolean = false,
    size: HapiTextFieldSize = HapiTextFieldSize.Field,
    focusRing: Boolean = false,
    ringKeepsBorder: Boolean = false,
    cornerRadius: Dp = 8.dp,
    keyboardOptions: KeyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
) {
    val tokens = MaterialTheme.hapiTokens
    var focused by remember { mutableStateOf(false) }
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) { if (autoFocus) focusRequester.requestFocus() }
    val shape = RoundedCornerShape(cornerRadius)
    // The color of a focused field's 2px ring; its hairline stays or gives way to the ring, as the page has it.
    val ring = if (ringKeepsBorder) tokens.link else tokens.button
    val hairline = when {
        focused && focusRing -> if (ringKeepsBorder) tokens.border else Color.Transparent
        focused -> tokens.link
        else -> tokens.border
    }
    // `h-8 px-2 text-xs` (the Codex history dialog's controls): 12/16 in a box 32 tall, 6 above and under inside its hairline.
    val inner = if (size == HapiTextFieldSize.Field) 10.dp else if (size == HapiTextFieldSize.Roomy) 8.dp else if (size == HapiTextFieldSize.Small) 6.dp else 4.dp
    val textStyle = if (size == HapiTextFieldSize.Field) MaterialTheme.typography.bodyLarge else if (size == HapiTextFieldSize.Small) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium
    // The box is one node — hairline included — to tests and to accessibility services; the field inside is another.
    Box(
        modifier = modifier
            .semantics { contentDescription = label }
            .testTag(tag)
            .let { if (enabled) it else it.alpha(0.6f) }
            .drawBehind {
                if (focused && focusRing) {
                    val width = 2.dp.toPx()
                    // `this.size`: the box being drawn (the parameter of the same name is the field's height).
                    val box = this.size
                    drawRoundRect(
                        color = ring,
                        topLeft = Offset(-width, -width),
                        size = Size(box.width + 2 * width, box.height + 2 * width),
                        cornerRadius = CornerRadius((cornerRadius + 2.dp).toPx(), (cornerRadius + 2.dp).toPx()),
                        style = Stroke(width = width),
                    )
                }
            }
            .border(
                1.dp,
                hairline,
                shape,
            )
            .background(tokens.bg, shape)
            .onFocusChanged { state ->
                val had = focused
                focused = state.isFocused
                // Only a field the editor was still holding reports a blur: the
                // report that comes with the field being disabled or taken out of
                // the composition is the editor closing, not the operator leaving.
                if (had && !state.isFocused) onFocusLost?.invoke()
            }
            // The hairline is part of the box's height.
            .padding(1.dp)
            .padding(
                start = if (size == HapiTextFieldSize.Field) 11.dp else 8.dp,
                top = inner,
                end = if (size == HapiTextFieldSize.Field) 47.dp else 8.dp,
                bottom = inner,
            ),
    ) {
        BasicTextField(
            value = value,
            onValueChange = { onValueChange(it.take(maxLength)) },
            enabled = enabled,
            singleLine = true,
            textStyle = textStyle.copy(color = tokens.fg),
            cursorBrush = SolidColor(tokens.link),
            keyboardOptions = keyboardOptions,
            keyboardActions = KeyboardActions(onDone = { onDone() }),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("$tag-input")
                .focusRequester(focusRequester)
                .onPreviewKeyEvent { event ->
                    if (event.type == KeyEventType.KeyDown && event.key == Key.Escape) {
                        onEscape()
                        true
                    } else {
                        false
                    }
                },
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) {
                        Text(text = placeholder, style = textStyle, color = MaterialTheme.hapi.hint)
                    }
                    inner()
                }
            },
        )
    }
}
