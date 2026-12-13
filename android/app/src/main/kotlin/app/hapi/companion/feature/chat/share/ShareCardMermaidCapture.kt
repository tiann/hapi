package app.hapi.companion.feature.chat.share

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import app.hapi.companion.ui.markdown.MermaidRenderSpec
import app.hapi.companion.ui.markdown.buildMermaidDocument
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/**
 * Off-screen Mermaid for the shared card (B/P6t): one throwaway [WebView] per
 * diagram, loaded with the same offline document the thread renders with
 * ([buildMermaidDocument] over the bundled `assets/mermaid/`), captured into a
 * bitmap the card can draw — the same pipeline [ShareCardMathCapture] uses for
 * formulas, so a card renders its diagrams and its formulas the same way, with
 * the same failure semantics.
 *
 * The view is never attached to a window. It is measured and laid out at the
 * card's content width *before* the document loads, so the page lays the
 * diagram out at the width it will be drawn at and its reported `scrollHeight`
 * is the height the card needs. Only a document that says it rendered (the
 * bridge's `onRendered`) may be captured: mermaid's own parse/render failures
 * arrive as `onError`, and a capture with no ink at all — a renderer that never
 * painted — is a failure too. Either one leaves the key out of the map, which
 * the layout reads as "print the fence's source instead".
 *
 * Nothing here can throw into the caller: a missing WebView provider, a load
 * error, a hung page (timeout) and a blank capture all resolve to null.
 */
internal object ShareCardMermaidCapture {

    /** How long one diagram may take before the card gives up on it. */
    const val TIMEOUT_MS: Long = 6_000L

    /** Per-view-instance `mermaid-<id>` element ids (web: `useId`). */
    private val DIAGRAM_IDS = AtomicLong(0)

    /**
     * Render one diagram at [widthPx] wide (the card's content width), at most
     * [heightCapPx] tall. Returns null when the renderer could not produce ink.
     */
    suspend fun capture(
        context: Context,
        request: ShareCardMermaidRequest,
        widthPx: Int,
        heightCapPx: Int,
        dark: Boolean = false,
    ): Bitmap? {
        if (widthPx <= 0 || heightCapPx <= 0 || request.source.isBlank()) return null
        return withContext(Dispatchers.Main) {
            withTimeoutOrNull(TIMEOUT_MS) {
                captureOnMain(context, request, widthPx, heightCapPx, dark)
            }
        }
    }

    /**
     * Render every diagram of [requests] (the batch form the dialog's pipeline
     * uses); keys that fail are absent, exactly like unreadable pictures and
     * unrenderable formulas.
     */
    suspend fun render(
        context: Context,
        requests: List<ShareCardMermaidRequest>,
        widthPx: Int,
        heightCapPx: Int,
        dark: Boolean = false,
    ): Map<String, Bitmap> {
        val out = LinkedHashMap<String, Bitmap>()
        for (request in requests) {
            val bitmap = capture(context, request, widthPx, heightCapPx, dark) ?: continue
            out[request.key] = bitmap
        }
        return out
    }

    /**
     * The document's bridge, as the card needs it: a height report, the
     * "rendered" signal carrying its generation, and the failure reason.
     * Callbacks arrive on the bridge's own thread; the capture only ever runs on
     * main, so [post] hops there first.
     */
    private class Bridge(
        private val main: Handler,
        private val onHeight: (Int) -> Unit,
        private val onRendered: () -> Unit,
        private val onError: () -> Unit,
    ) {
        private val released = AtomicBoolean(false)

        fun release() {
            released.set(true)
        }

        @JavascriptInterface
        fun onHeight(px: Int) {
            if (px > 0) post { onHeight(px) }
        }

        @JavascriptInterface
        fun onRendered(generation: Int) {
            post { onRendered() }
        }

        @JavascriptInterface
        fun onError(generation: Int, message: String?) {
            post { onError() }
        }

        private fun post(block: () -> Unit) {
            if (released.get()) return
            main.post { if (!released.get()) block() }
        }
    }

    private suspend fun captureOnMain(
        context: Context,
        request: ShareCardMermaidRequest,
        widthPx: Int,
        heightCapPx: Int,
        dark: Boolean,
    ): Bitmap? = suspendCancellableCoroutine { continuation ->
        val main = Handler(Looper.getMainLooper())
        val done = AtomicBoolean(false)
        var view: WebView? = null
        var bridge: Bridge? = null
        // The document reports a height before (or right after) it says it has
        // rendered; a capture happens once both are known.
        var rendered = false
        var reportedHeight = 0

        fun release() {
            bridge?.release()
            val target = view ?: return
            view = null
            runCatching { target.stopLoading() }
            runCatching { target.destroy() }
        }

        fun finish(bitmap: Bitmap?) {
            if (!done.compareAndSet(false, true)) return
            release()
            if (continuation.isActive) continuation.resume(bitmap)
        }

        fun captureNow() {
            if (done.get() || !rendered || reportedHeight <= 0) return
            val target = view
            if (target == null) {
                finish(null)
                return
            }
            val height = reportedHeight.coerceIn(1, heightCapPx)
            val drawn = runCatching { drawInto(target, widthPx, height) }.getOrNull()
            // Cropped to the diagram's own ink: the card needs its aspect ratio,
            // and a blank capture has none to give (the source is the fallback).
            val diagram = drawn?.let { runCatching { ShareCardMath.cropToInk(it) }.getOrNull() }
            if (diagram != null && diagram !== drawn) drawn?.recycle()
            finish(diagram)
        }

        fun measuredHeight(): Int = reportedHeight

        val heightReporter: (Int) -> Unit = { px ->
            if (reportedHeight <= 0) reportedHeight = px
            captureNow()
        }
        val renderedReporter: () -> Unit = {
            rendered = true
            // The document reports its height right after this callback; asking
            // once more covers a report that was dropped before it landed.
            if (measuredHeight() <= 0) {
                view?.evaluateJavascript(
                    "(function(){var b=document.body;return Math.max(" +
                        "document.documentElement?document.documentElement.scrollHeight:0," +
                        "b?b.scrollHeight:0)|0})()",
                ) { value ->
                    value?.trim('"')?.toIntOrNull()?.let { px -> if (px > 0) heightReporter(px) }
                }
            }
            captureNow()
        }
        val errorReporter: () -> Unit = { finish(null) }

        val created = runCatching {
            createView(
                context = context,
                main = main,
                widthPx = widthPx,
                heightCapPx = heightCapPx,
                onHeight = { px -> heightReporter(px) },
                onRendered = { renderedReporter() },
                onError = { errorReporter() },
            )
        }.getOrNull()
        if (created == null) {
            finish(null)
            return@suspendCancellableCoroutine
        }
        view = created.first
        bridge = created.second
        val spec = MermaidRenderSpec(
            code = request.source,
            dark = dark,
            diagramId = DIAGRAM_IDS.incrementAndGet().toString(),
        )
        runCatching {
            created.first.loadDataWithBaseURL(
                "file:///android_asset/mermaid/",
                buildMermaidDocument(spec, generation = 1),
                "text/html",
                "utf-8",
                null,
            )
        }.onFailure { finish(null) }
        // A diagram whose document answered nothing at all is settled by the
        // caller's timeout; the cancellation path releases the view first.
        continuation.invokeOnCancellation {
            main.post { finish(null) }
        }
    }

    /**
     * The card's own copy of the thread's offline Mermaid view: bundled assets
     * only, every network scheme refused, software layer so a detached view
     * still paints into our canvas.
     *
     * Returning a [Bridge] hands its lifetime to the caller: releasing it makes
     * every later callback a no-op, so nothing can land after [WebView.destroy].
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createView(
        context: Context,
        main: Handler,
        widthPx: Int,
        heightCapPx: Int,
        onHeight: (Int) -> Unit,
        onRendered: () -> Unit,
        onError: () -> Unit,
    ): Pair<WebView, Bridge> {
        val bridge = Bridge(main, onHeight, onRendered, onError)
        val view = WebView(context).apply {
            settings.apply {
                javaScriptEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                cacheMode = WebSettings.LOAD_NO_CACHE
                blockNetworkLoads = true
            }
            setBackgroundColor(Color.TRANSPARENT)
            setLayerType(View.LAYER_TYPE_SOFTWARE, null)
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            addJavascriptInterface(bridge, "MermaidBridge")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? = when (request.url.scheme?.lowercase()) {
                    "http", "https", "ws", "wss" -> WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        ByteArrayInputStream(ByteArray(0)),
                    )

                    else -> super.shouldInterceptRequest(view, request)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true
            }
        }
        // Laid out before the document loads: the page then measures and wraps
        // its diagram at the width the card will draw it at, so the height it
        // reports is the height the card needs.
        runCatching {
            view.measure(
                View.MeasureSpec.makeMeasureSpec(widthPx, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(heightCapPx, View.MeasureSpec.EXACTLY),
            )
            view.layout(0, 0, widthPx, heightCapPx)
        }
        return view to bridge
    }

    /** Lay the detached view out at exactly the box we want and paint it there. */
    private fun drawInto(view: WebView, width: Int, height: Int): Bitmap {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        view.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
        )
        view.layout(0, 0, width, height)
        view.draw(canvas)
        return bitmap
    }
}
