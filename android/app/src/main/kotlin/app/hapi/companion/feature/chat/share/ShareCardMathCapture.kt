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
import app.hapi.companion.ui.markdown.MathRenderSpec
import app.hapi.companion.ui.markdown.buildMathDocument
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

/**
 * Off-screen KaTeX for the shared card (A): one throwaway [WebView] per
 * formula, loaded with the same offline document the thread renders with
 * ([buildMathDocument] over the bundled `assets/katex/`), captured into a
 * bitmap the card can draw.
 *
 * The view is never attached to a window, so it renders through its software
 * layer into our own canvas. The document reports its height through the
 * `MathBridge` JS interface (ResizeObserver + load + timeout); the page's own
 * `onPageFinished` re-measures `scrollHeight` as a second chance. Whichever
 * lands first is captured, the view is destroyed, and a capture with no ink at
 * all — a renderer that never painted — is reported as a failure so the card
 * prints the formula's source instead of an empty box.
 *
 * Nothing here can throw into the caller: a missing WebView provider, a load
 * error, a hung page (timeout) and a blank capture all resolve to null.
 */
internal object ShareCardMathCapture {

    /** How long one formula may take before the card gives up on it. */
    const val TIMEOUT_MS: Long = 4_000L

    /**
     * Render one formula at [widthPx] wide (the card's content width), at most
     * [heightCapPx] tall. Returns null when the renderer could not produce ink.
     */
    suspend fun capture(
        context: Context,
        request: ShareCardMathRequest,
        widthPx: Int,
        heightCapPx: Int,
        textColorArgb: Int,
        fontSizePx: Int,
    ): Bitmap? {
        if (widthPx <= 0 || heightCapPx <= 0 || request.latex.isBlank()) return null
        return withContext(Dispatchers.Main) {
            withTimeoutOrNull(TIMEOUT_MS) {
                captureOnMain(context, request, widthPx, heightCapPx, textColorArgb, fontSizePx)
            }
        }
    }

    /**
     * Render every formula of [requests] (the batch form the dialog's pipeline
     * uses); keys that fail are absent, exactly like unreadable pictures.
     */
    suspend fun render(
        context: Context,
        requests: List<ShareCardMathRequest>,
        widthPx: Int,
        heightCapPx: Int,
        textColorArgb: Int,
        fontSizePx: Int,
    ): Map<String, Bitmap> {
        val out = LinkedHashMap<String, Bitmap>()
        for (request in requests) {
            val bitmap = capture(context, request, widthPx, heightCapPx, textColorArgb, fontSizePx) ?: continue
            out[request.key] = bitmap
        }
        return out
    }

    /** Height reporter the document calls as `MathBridge.onHeight(cssPx)`. */
    private class HeightBridge(private val onHeight: (Int) -> Unit) {
        @JavascriptInterface
        fun onHeight(px: Int) {
            if (px > 0) onHeight(px)
        }
    }

    private suspend fun captureOnMain(
        context: Context,
        request: ShareCardMathRequest,
        widthPx: Int,
        heightCapPx: Int,
        textColorArgb: Int,
        fontSizePx: Int,
    ): Bitmap? = suspendCancellableCoroutine { continuation ->
        val main = Handler(Looper.getMainLooper())
        val done = AtomicBoolean(false)
        var view: WebView? = null

        fun release() {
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

        val onHeight: (Int) -> Unit = { cssPx ->
            // The bridge calls in on the JS thread; the WebView only answers on main.
            main.post {
                if (!done.get()) {
                    val target = view
                    if (target == null) {
                        finish(null)
                    } else {
                        val height = cssPx.coerceIn(1, heightCapPx)
                        val bitmap = runCatching { drawInto(target, widthPx, height) }.getOrNull()
                        // Cropped to the formula's own ink: the card needs its
                        // aspect ratio, and a blank capture has none to give.
                        val formula = bitmap?.let { runCatching { ShareCardMath.cropToInk(it) }.getOrNull() }
                        if (formula != null && formula !== bitmap) bitmap?.recycle()
                        finish(formula)
                    }
                }
            }
        }

        val created = runCatching { createView(context, onHeight) }.getOrNull()
        if (created == null) {
            finish(null)
            return@suspendCancellableCoroutine
        }
        view = created
        val spec = MathRenderSpec(
            latex = request.latex,
            displayMode = request.display,
            textColorArgb = textColorArgb,
            fontSizePx = fontSizePx.coerceAtLeast(1),
        )
        runCatching {
            created.loadDataWithBaseURL(
                "file:///android_asset/katex/",
                buildMathDocument(spec),
                "text/html",
                "utf-8",
                null,
            )
        }.onFailure { finish(null) }

        continuation.invokeOnCancellation {
            main.post { finish(null) }
        }
    }

    /**
     * The card's own copy of the thread's offline WebView: bundled assets only,
     * every network scheme refused, software layer so a detached view still
     * paints into our canvas.
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createView(context: Context, onHeight: (Int) -> Unit): WebView =
        WebView(context).apply {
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
            addJavascriptInterface(HeightBridge(onHeight), "MathBridge")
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

                override fun onPageFinished(view: WebView, url: String?) {
                    // Second chance: the document's own report is the first, this
                    // re-measure the one that still lands if the bridge was slow.
                    view.evaluateJavascript(
                        "(function(){var b=document.body;return Math.max(" +
                            "document.documentElement?document.documentElement.scrollHeight:0," +
                            "b?b.scrollHeight:0)|0})()",
                    ) { value ->
                        value?.toIntOrNull()?.let(onHeight)
                    }
                }
            }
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
