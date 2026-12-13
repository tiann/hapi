package app.hapi.companion.feature.chat

import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout

/**
 * [Modifier.padding]'s top inset, read where the box is measured instead of
 * where the composition is written.
 *
 * The difference is what a changing height costs. `padding(top = …)` reads the
 * height while composing, so every change of it — a notice strip appearing, the
 * session-status fold opening under an animation, the header growing a metadata
 * line — invalidates the whole page that owns the value: on this screen that is
 * the transcript, the composer and every overlay under them, once per frame
 * while an animation runs. Read here, the number is taken in the layout pass: a
 * change only re-measures and re-places the content below it, which is all a
 * top inset ever meant.
 *
 * Semantics are the ones `padding` has: the content is measured with the inset
 * taken out of its height and placed that far down, so `fillMaxSize` inside
 * fills the space that is left.
 */
internal fun Modifier.topInset(heightPx: () -> Int): Modifier = layout { measurable, constraints ->
    val inset = heightPx().coerceAtLeast(0)
    val placeable = measurable.measure(
        constraints.copy(
            minHeight = (constraints.minHeight - inset).coerceAtLeast(0),
            maxHeight = (constraints.maxHeight - inset).coerceAtLeast(0),
        ),
    )
    layout(placeable.width, placeable.height + inset) {
        placeable.place(0, inset)
    }
}
