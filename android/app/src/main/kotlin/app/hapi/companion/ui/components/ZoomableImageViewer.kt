package app.hapi.companion.ui.components

import android.os.Build
import android.view.WindowManager
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.doOnAttach
import app.hapi.companion.R
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.compose.AsyncImagePainter

/** Web `BACKDROP_CLICK_MAX_MOVEMENT` (4 px ≈ 4 dp) for backdrop tap-to-close. */
private val BackdropClickMaxMovement = 4.dp

/** Transient gesture bookkeeping (the web component's pointer refs). */
private class DragGesture(val pointerId: Long, val start: Offset, val origin: Offset)

private class PinchGesture(
    val startDistance: Float,
    val startScale: Float,
    val startCenter: Offset,
    val origin: Offset,
)

private class BackdropPress(val pointerId: Long, val start: Offset)

/** What the viewer renders for one gallery entry. */
@Immutable
sealed interface ZoomableImageContent {
    /**
     * Anything Coil can load — hub URL strings (generated images, scratchlist
     * attachments) or raw [ByteArray]s (files viewer); `imageLoader` may carry
     * the per-hub authed loader (null falls back to the context loader). SVG
     * documents decode when that loader has `SvgDecoder` registered, matching
     * the web's `<img src>` treatment.
     */
    @Immutable
    data class Loaded(val model: Any, val imageLoader: ImageLoader? = null) : ZoomableImageContent

    /** An already-decoded bitmap (e.g. wire `previewUrl` bubble thumbnails). */
    @Immutable
    data class Decoded(val bitmap: ImageBitmap) : ZoomableImageContent
}

@Immutable
data class ZoomableImage(
    val content: ZoomableImageContent,
    val fileName: String,
)

/**
 * Full-screen zoomable image viewer, the Android take on web
 * `ImagePreview.tsx`: a title bar (truncated file name, optional ←/→ paging
 * with an "n / N" counter, − / percent-reset / + zoom buttons, close) over a
 * canvas that pinches (0.25–8×), pans, double-taps to reset, and closes on a
 * backdrop tap that barely moved. Paging resets the view, like the web.
 *
 * The web assembles galleries by scanning the DOM for triggers sharing a
 * `galleryId`; that registry has no Android equivalent, so callers pass the
 * [images] list and [initialIndex] explicitly (single-image call sites pass
 * one entry and get no paging chrome, matching the 1-image web gallery).
 * [onDismiss] is read via [rememberUpdatedState] so recomposing with a fresh
 * lambda never cancels an in-flight pinch or invokes a stale callback.
 */
@Composable
fun ZoomableImageViewerDialog(
    images: List<ZoomableImage>,
    onDismiss: () -> Unit,
    initialIndex: Int = 0,
) {
    if (images.isEmpty()) return
    // The page the user is on. Clamped on every composition below, not only
    // when first remembered: a caller that recomposes with a shorter gallery
    // while a later page is on screen must not index past the end.
    var pageIndex by remember { mutableIntStateOf(initialIndex.coerceIn(0, images.lastIndex)) }
    val index = pageIndex.coerceIn(0, images.lastIndex)
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }

    val current = images[index]
    // Scoped per `current` during composition (not LaunchedEffect): Coil hits
    // memory-cached images synchronously in onRemembered/onState before a
    // LaunchedEffect runs, so resetting in an effect would wipe intrinsic back
    // to null and treat taps on the image as backdrop-dismiss clicks.
    val loadedIntrinsicState = remember(current) { mutableStateOf<Size?>(null) }
    val intrinsic = when (val content = current.content) {
        is ZoomableImageContent.Decoded ->
            Size(content.bitmap.width.toFloat(), content.bitmap.height.toFloat())
        is ZoomableImageContent.Loaded -> loadedIntrinsicState.value
    }
    val currentIntrinsic by rememberUpdatedState(intrinsic)
    val currentOnDismiss by rememberUpdatedState(onDismiss)

    fun resetView() {
        scale = 1f
        offset = Offset.Zero
    }

    fun showImage(next: Int) {
        pageIndex = next.coerceIn(0, images.lastIndex)
        resetView()
    }

    Dialog(
        onDismissRequest = { currentOnDismiss() },
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        ConfigureViewerSystemBars()
        Column(
            modifier = Modifier
                .fillMaxSize()
                // Extend the backdrop, not the toolbar or the zoom canvas,
                // behind the bars and any cutout.
                .background(Color.Black.copy(alpha = 0.9f))
                .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout)),
        ) {
            ZoomableTitleBar(
                fileName = current.fileName,
                index = index,
                count = images.size,
                scale = scale,
                onPrev = { showImage(index - 1) },
                onNext = { showImage(index + 1) },
                onZoomOut = { scale = ImageViewerMath.zoomBy(scale, -ImageViewerMath.SCALE_STEP) },
                onZoomIn = { scale = ImageViewerMath.zoomBy(scale, ImageViewerMath.SCALE_STEP) },
                onReset = { resetView() },
                onClose = { currentOnDismiss() },
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    // Device-test handle for gesture injection (the gallery
                    // itself has no semantic role to target).
                    .testTag("zoomable-canvas")
                    // The transformed image draws after ZoomableTitleBar in
                    // this Column, so an unclipped canvas lets a zoomed
                    // portrait image or an upward pan paint over the filename
                    // and the Close/reset controls (review r4361795961):
                    // clip all drawing to the canvas below the toolbar.
                    .clipToBounds()
                    // Unit-keyed on purpose: the gesture state lives in the
                    // composable states (scale/offset/intrinsic), so a parent
                    // recomposition must not cancel an in-flight pinch.
                    .pointerInput(Unit) {
                        val backdropMaxMovement = BackdropClickMaxMovement.toPx()
                        val doubleTapTimeoutMillis = viewConfiguration.doubleTapTimeoutMillis
                        val tapMaxMovement = viewConfiguration.touchSlop
                        val tapTracker = ImageViewerTapTracker(doubleTapTimeoutMillis, tapMaxMovement)
                        var drag: DragGesture? = null
                        var pinch: PinchGesture? = null
                        var backdropPress: BackdropPress? = null

                        fun overImage(position: Offset): Boolean {
                            val intrinsicSize = currentIntrinsic ?: return false
                            val box = Size(size.width.toFloat(), size.height.toFloat())
                            val fitted = ImageViewerMath.fittedSize(intrinsicSize, box) ?: return false
                            return ImageViewerMath.visualRect(box, fitted, scale, offset).contains(position)
                        }

                        fun beginPinch(pointers: Map<Long, Offset>) {
                            val iterator = pointers.entries.iterator()
                            val first = iterator.next()
                            val second = iterator.next()
                            pinch = PinchGesture(
                                startDistance = ImageViewerMath.distance(first.value, second.value),
                                startScale = scale,
                                startCenter = ImageViewerMath.midpoint(first.value, second.value),
                                origin = offset,
                            )
                            drag = null
                            backdropPress = null
                            // The gesture became a pinch: never a tap now, and
                            // the remembered tap no longer counts (review
                            // r4361795975).
                            tapTracker.onMultiPointer()
                        }

                        fun pointerUp(
                            change: PointerInputChange,
                            pointers: LinkedHashMap<Long, Offset>,
                            isRelease: Boolean,
                        ) {
                            // The web checks the backdrop close BEFORE dropping the
                            // pointer (map size 1 == this was the only finger).
                            val press = backdropPress
                            if (press != null && press.pointerId == change.id.value &&
                                pointers.size == 1 && isRelease &&
                                ImageViewerMath.isBackdropClick(
                                    ImageViewerMath.distance(change.position, press.start),
                                    backdropMaxMovement,
                                )
                            ) {
                                pointers.remove(change.id.value)
                                backdropPress = null
                                drag = null
                                currentOnDismiss()
                                return
                            }
                            pointers.remove(change.id.value)
                            if (backdropPress?.pointerId == change.id.value) backdropPress = null
                            if (drag?.pointerId == change.id.value) drag = null
                            if (pointers.size == 1) {
                                // Remaining finger picks up the pan (web does the same).
                                pinch = null
                                val remaining = pointers.entries.first()
                                drag = DragGesture(remaining.key, remaining.value, offset)
                            } else if (pointers.isEmpty()) {
                                pinch = null
                                // Double-tap on the image resets (web onDoubleClick);
                                // the tracker owns eligibility — a gesture that
                                // pinched, dragged, or outlasted the tap limits
                                // never counts as the second tap.
                                when (
                                    tapTracker.classifyRelease(
                                        releasePosition = change.position,
                                        releaseUptime = change.uptimeMillis,
                                        isRelease = isRelease,
                                        isOverImage = overImage(change.position),
                                    )
                                ) {
                                    TapOutcome.DOUBLE_TAP -> resetView()
                                    TapOutcome.SINGLE_TAP, TapOutcome.NOT_A_TAP -> Unit
                                }
                            }
                        }

                        awaitEachGesture {
                            val firstDown = awaitFirstDown(requireUnconsumed = false)
                            val pointers = LinkedHashMap<Long, Offset>()
                            pointers[firstDown.id.value] = firstDown.position
                            tapTracker.beginGesture(firstDown.position, firstDown.uptimeMillis)
                            // Only a press on the exposed backdrop is a close candidate.
                            backdropPress = if (!overImage(firstDown.position)) {
                                BackdropPress(firstDown.id.value, firstDown.position)
                            } else {
                                null
                            }
                            drag = DragGesture(firstDown.id.value, firstDown.position, offset)
                            pinch = null

                            var gestureEnded = false
                            while (!gestureEnded) {
                                val event = awaitPointerEvent()
                                val isRelease = event.type == PointerEventType.Release
                                val lifted = ArrayList<PointerInputChange>()
                                for (change in event.changes) {
                                    if (change.pressed) {
                                        val wasTracked = pointers.containsKey(change.id.value)
                                        pointers.putIfAbsent(change.id.value, change.position)
                                        if (!wasTracked) tapTracker.onPointerPosition(change.position)
                                        if (pointers.size >= 2 && pinch == null) beginPinch(pointers)
                                    } else if (pointers.containsKey(change.id.value)) {
                                        lifted.add(change)
                                    }
                                }
                                if (lifted.isNotEmpty()) {
                                    // Compose has no cancel event type — cancelled streams
                                    // arrive as all-up changes, handled like ups (release-only
                                    // affordances just check [isRelease]).
                                    for (change in lifted) {
                                        pointerUp(change, pointers, isRelease)
                                    }
                                } else {
                                    for (change in event.changes) {
                                        if (change.pressed) {
                                            pointers[change.id.value] = change.position
                                            tapTracker.onPointerPosition(change.position)
                                            backdropPress?.let { press ->
                                                if (change.id.value == press.pointerId &&
                                                    !ImageViewerMath.isBackdropClick(
                                                        ImageViewerMath.distance(change.position, press.start),
                                                        backdropMaxMovement,
                                                    )
                                                ) {
                                                    backdropPress = null
                                                }
                                            }
                                        }
                                    }
                                    val activePinch = pinch
                                    if (pointers.size >= 2 && activePinch != null) {
                                        val iterator = pointers.entries.iterator()
                                        val a = iterator.next().value
                                        val b = iterator.next().value
                                        scale = ImageViewerMath.pinchScale(
                                            activePinch.startScale,
                                            activePinch.startDistance,
                                            ImageViewerMath.distance(a, b),
                                        )
                                        offset = ImageViewerMath.pinchOffset(
                                            activePinch.origin,
                                            activePinch.startCenter,
                                            ImageViewerMath.midpoint(a, b),
                                        )
                                    } else if (pointers.size == 1) {
                                        val activeDrag = drag
                                        if (activeDrag != null && activeDrag.pointerId == pointers.keys.first()) {
                                            offset = ImageViewerMath.dragOffset(
                                                activeDrag.origin,
                                                activeDrag.start,
                                                pointers.values.first(),
                                            )
                                        }
                                    }
                                    if ((drag != null || pinch != null) && pointers.isNotEmpty()) {
                                        event.changes.forEach { if (it.positionChanged()) it.consume() }
                                    }
                                }
                                if (pointers.isEmpty()) gestureEnded = true
                            }
                        }
                    },
            ) {
                val transform = Modifier.graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                    translationX = offset.x
                    translationY = offset.y
                }
                when (val content = current.content) {
                    is ZoomableImageContent.Loaded -> LoadedImage(
                        content = content,
                        fileName = current.fileName,
                        onIntrinsic = { loadedIntrinsicState.value = it },
                        modifier = Modifier.fillMaxSize().then(transform),
                    )
                    is ZoomableImageContent.Decoded -> Image(
                        bitmap = content.bitmap,
                        contentDescription = current.fileName,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier.fillMaxSize().then(transform),
                    )
                }
            }
        }
    }
}

@Composable
private fun ConfigureViewerSystemBars() {
    val view = LocalView.current
    SideEffect {
        // This is a separate Android window: the Activity's edge-to-edge
        // setup and icon colors don't configure this dark viewer.
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        @Suppress("DEPRECATION")
        run {
            window.statusBarColor = Color.Transparent.toArgb()
            window.navigationBarColor = Color.Transparent.toArgb()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isStatusBarContrastEnforced = false
                window.isNavigationBarContrastEnforced = false
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            window.attributes.layoutInDisplayCutoutMode != WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        ) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            }
        }
        // Dialog content can be composed before show(); the platform insets
        // controller isn't guaranteed to exist until its view is attached.
        view.doOnAttach {
            WindowCompat.getInsetsController(window, window.decorView).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
        }
    }
}

@Composable
private fun LoadedImage(
    content: ZoomableImageContent.Loaded,
    fileName: String,
    onIntrinsic: (Size?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val onState: (AsyncImagePainter.State) -> Unit = { state ->
        onIntrinsic(
            when (state) {
                is AsyncImagePainter.State.Success -> state.painter.intrinsicSize.takeIf { it.isSpecified }
                else -> null
            },
        )
    }
    val loader = content.imageLoader
    if (loader != null) {
        AsyncImage(
            model = content.model,
            contentDescription = fileName,
            imageLoader = loader,
            onState = onState,
            contentScale = ContentScale.Fit,
            modifier = modifier,
        )
    } else {
        AsyncImage(
            model = content.model,
            contentDescription = fileName,
            onState = onState,
            contentScale = ContentScale.Fit,
            modifier = modifier,
        )
    }
}

@Composable
private fun ZoomableTitleBar(
    fileName: String,
    index: Int,
    count: Int,
    scale: Float,
    onPrev: () -> Unit,
    onNext: () -> Unit,
    onZoomOut: () -> Unit,
    onZoomIn: () -> Unit,
    onReset: () -> Unit,
    onClose: () -> Unit,
) {
    // Two rows, not one: the CI device shards run a default-profile AVD with
    // a 320dp-class screen, and one row of fixed chrome (filename + prev /
    // counter / next + three zoom buttons + close ≈ 326dp even with the caps
    // below) starves the weighted filename to zero width. Row 1 gives the
    // name the full bar minus Close; row 2 carries paging + zoom with a
    // flexible spacer, so every control stays on screen at any width.
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color.Black.copy(alpha = 0.5f))
            // Device-test handle: the toolbar region the clipped canvas must
            // never paint over.
            .testTag("zoomable-title-bar")
            .padding(horizontal = 4.dp),
    ) {
        Row(
            modifier = Modifier.padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = fileName,
                color = Color.White,
                fontSize = 14.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 8.dp),
            )
            IconButton(onClick = onClose) {
                Icon(
                    Icons.Filled.Close,
                    tint = Color.White,
                    contentDescription = stringResource(R.string.files_image_viewer_close),
                )
            }
        }
        Row(
            modifier = Modifier.padding(bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (count > 1) {
                IconButton(onClick = onPrev, enabled = index > 0) {
                    Icon(
                        Icons.AutoMirrored.Filled.KeyboardArrowLeft,
                        tint = Color.White,
                        contentDescription = stringResource(R.string.files_image_viewer_previous),
                    )
                }
                Text(
                    text = stringResource(R.string.files_image_viewer_counter, index + 1, count),
                    color = Color.White.copy(alpha = 0.7f),
                    fontSize = 12.sp,
                    maxLines = 1,
                )
                IconButton(onClick = onNext, enabled = index < count - 1) {
                    Icon(
                        Icons.AutoMirrored.Filled.KeyboardArrowRight,
                        tint = Color.White,
                        contentDescription = stringResource(R.string.files_image_viewer_next),
                    )
                }
            }
            Spacer(modifier = Modifier.weight(1f))
            val buttonColors = ButtonDefaults.textButtonColors(
                contentColor = Color.White,
                disabledContentColor = Color.White.copy(alpha = 0.4f),
            )
            // "−"/percent/"+" alone are meaningless to screen readers — the
            // toolbar review asked for descriptions, so the buttons carry
            // them. The caps only bound the percent label as it grows; the
            // spacer above is what keeps the row fitting narrow screens.
            val zoomOutDescription = stringResource(R.string.files_image_viewer_zoom_out)
            val resetDescription = stringResource(R.string.files_image_viewer_reset)
            val zoomInDescription = stringResource(R.string.files_image_viewer_zoom_in)
            val zoomPadding = PaddingValues(horizontal = 8.dp)
            TextButton(
                onClick = onZoomOut,
                enabled = scale > ImageViewerMath.MIN_SCALE,
                colors = buttonColors,
                contentPadding = zoomPadding,
                modifier = Modifier
                    .widthIn(max = 44.dp)
                    .semantics { contentDescription = zoomOutDescription },
            ) {
                Text(text = "−", fontSize = 18.sp)
            }
            TextButton(
                onClick = onReset,
                colors = buttonColors,
                contentPadding = zoomPadding,
                modifier = Modifier
                    .widthIn(max = 56.dp)
                    .semantics { contentDescription = resetDescription },
            ) {
                Text(text = "${ImageViewerMath.zoomPercent(scale)}%", fontSize = 13.sp)
            }
            TextButton(
                onClick = onZoomIn,
                enabled = scale < ImageViewerMath.MAX_SCALE,
                colors = buttonColors,
                contentPadding = zoomPadding,
                modifier = Modifier
                    .widthIn(max = 44.dp)
                    .semantics { contentDescription = zoomInDescription },
            ) {
                Text(text = "+", fontSize = 16.sp)
            }
        }
    }
}
