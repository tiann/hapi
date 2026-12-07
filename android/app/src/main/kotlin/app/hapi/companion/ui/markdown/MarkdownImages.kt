package app.hapi.companion.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.isFinite
import java.io.FileNotFoundException
import kotlin.math.ceil
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownTransforms
import coil.ImageLoader
import coil.compose.AsyncImagePainter
import coil.compose.SubcomposeAsyncImage
import coil.compose.SubcomposeAsyncImageContent
import coil.decode.DataSource
import coil.decode.ImageSource
import coil.fetch.FetchResult
import coil.fetch.Fetcher
import coil.fetch.SourceResult
import coil.imageLoader
import coil.key.Keyer
import coil.request.Options
import okio.Buffer
import org.commonmark.node.Code
import org.commonmark.node.Image
import org.commonmark.node.Node
import org.commonmark.node.Text as MdText

// ── src routing (web `classifyTarget` parity) ─────────────────────────────

/**
 * A markdown image src the inline renderer can actually load. Classification
 * mirrors the web's `resolveMarkdownFileImage` (`markdown-file-assets.ts`):
 * the chat message is the containing "file" (`.hapi-chat-message.md`), so
 * scheme-less srcs resolve relative to the workspace root, absolute srcs are
 * containment-checked against it, anchors / SPA routes / unknown extensions
 * are not images (text fallback), and only `http`/`https` count as remote.
 *
 * web 同构/分歧:
 * - Relative image paths (`![chart](chart.png)`) are workspace files read
 *   through the session file API on both platforms. Native has no page URL
 *   to resolve against, so a hub-joined URL would only ever hit the hub's SPA
 *   fallback (`index.html`, 200 text/html) and fail to decode.
 * - Protocol-relative `//host/x` is a cross-origin remote image on both; the
 *   browser resolves it against the page scheme (https), native does the same
 *   explicitly because Coil needs a scheme.
 * - `data:` srcs are rejected exactly like the web strips them (a known
 *   upstream limitation); `mailto:`/`irc:`/custom schemes degrade to the
 *   classified-link fallback instead of a browser-broken `<img>`.
 */
internal sealed interface MarkdownImageSrc {
    /** Remote image; loaded without hub credentials (web sends none). */
    data class Absolute(val url: String) : MarkdownImageSrc

    /** Workspace file of the open session; bytes come from the session file API. */
    data class SessionFile(val path: String) : MarkdownImageSrc
}

/** Resolve a markdown image destination; null degrades to the link fallback. */
internal fun resolveMarkdownImageSrc(
    destination: String,
    workspacePath: String?,
    canReadSessionFile: Boolean = true,
): MarkdownImageSrc? {
    val raw = destination.trim()
    if (raw.isEmpty()) return null
    // Anchors are never images (web: `anchor` → inert text).
    if (raw.startsWith("#") || raw.startsWith("?")) return null
    // Remote: protocol-relative resolves against the page scheme (https).
    if (raw.startsWith("//")) return MarkdownImageSrc.Absolute("https:$raw")
    if (REMOTE_URL.containsMatchIn(raw)) return MarkdownImageSrc.Absolute(upgradeRemoteUrl(raw))
    if (HrefPolicy.hasScheme(raw) && !MarkdownTransforms.isWindowsAbsolutePath(raw)) {
        // Deny-listed schemes (javascript/data/vbscript/file) plus everything a
        // browser could not render as an image either (mailto/irc/custom).
        return null
    }
    // Known in-app routes are anchors on the web, never images.
    if (isKnownSpaHref(raw)) return null

    val decoded = percentDecodeOrNull(stripHrefMeta(raw)) ?: return null
    if (decoded.isEmpty() || decoded.startsWith("~/")) return null
    if (!MarkdownTransforms.hasKnownFileExtension(decoded) && markdownImageMimeType(decoded) == null) return null

    val absolute = decoded.startsWith('/') || MarkdownTransforms.isWindowsAbsolutePath(decoded)
    val path = normalizeLocalPath(decoded) ?: return null
    if (absolute) {
        val root = workspacePath ?: return null
        if (!isWithinWorkspace(path, root)) return null
    }
    if (!canReadSessionFile) return null
    return MarkdownImageSrc.SessionFile(path)
}

private val REMOTE_URL = Regex("""^https?://""", RegexOption.IGNORE_CASE)

/**
 * Coil's `HttpUriFetcher` compares the scheme literally against "http"/"https",
 * so the scheme segment is lowered. Cleartext is upgraded the way a browser
 * loads mixed content on an https page (and the manifest forbids cleartext
 * anyway: `usesCleartextTraffic="false"`). Everything after `://` is untouched.
 */
internal fun upgradeRemoteUrl(raw: String): String =
    "https" + raw.substring(raw.indexOf("://"))

/** Web `IMAGE_MIME_BY_EXTENSION` — the extension gate for image targets. */
internal fun markdownImageMimeType(path: String): String? {
    val extension = path.split('.', '/', '\\').last().lowercase()
    return IMAGE_MIME_BY_EXTENSION[extension]
}

private val IMAGE_MIME_BY_EXTENSION: Map<String, String> = mapOf(
    "apng" to "image/apng",
    "avif" to "image/avif",
    "bmp" to "image/bmp",
    "gif" to "image/gif",
    "ico" to "image/x-icon",
    "jpeg" to "image/jpeg",
    "jpg" to "image/jpeg",
    "png" to "image/png",
    "svg" to "image/svg+xml",
    "tif" to "image/tiff",
    "tiff" to "image/tiff",
    "webp" to "image/webp",
)

/** Web `STATIC_SPA_PATHS` + `SESSION_SPA_PATH` (`markdown-href-policy.ts`). */
private val SPA_PATHS: Set<String> = setOf(
    "/", "/browse", "/share", "/sessions", "/settings", "/settings/general", "/settings/display",
    "/settings/chat", "/settings/shortcuts", "/settings/voice", "/settings/voice/voices",
    "/settings/voice/advanced", "/settings/machines", "/settings/about", "/settings/storage", "/settings/usage",
)
private val SPA_SESSION_PATH = Regex("""^/sessions/[^/]+(?:/(?:files|file|terminal))?/?$""")

private fun isKnownSpaHref(href: String): Boolean {
    val path = stripHrefMeta(href).trimEnd('/')
    if (path in SPA_PATHS) return true
    return SPA_SESSION_PATH.matches(path.ifEmpty { "/" })
}

/** Web `stripHrefMeta`: cut at the first `#` or `?`. */
private fun stripHrefMeta(value: String): String {
    val hash = value.indexOf('#')
    val query = value.indexOf('?')
    val cut = when {
        hash < 0 -> query
        query < 0 -> hash
        else -> minOf(hash, query)
    }
    return if (cut < 0) value else value.substring(0, cut)
}

/** Percent-decode `%HH` UTF-8 escapes; returns null on malformed `%` sequences. */
internal fun percentDecodeOrNull(value: String): String? {
    if ('%' !in value) return value
    val out = java.io.ByteArrayOutputStream(value.length)
    var i = 0
    while (i < value.length) {
        if (value[i] == '%') {
            if (i + 3 > value.length) return null
            val hi = Character.digit(value[i + 1], 16)
            val lo = Character.digit(value[i + 2], 16)
            if (hi < 0 || lo < 0) return null
            out.write((hi shl 4) or lo)
            i += 3
        } else {
            // Encode contiguous non-'%' runs together so UTF-16 surrogate pairs
            // (non-BMP characters like emoji) are not split into U+FFFD bytes.
            val start = i
            while (i < value.length && value[i] != '%') {
                i += 1
            }
            val b = value.substring(start, i).toByteArray(Charsets.UTF_8)
            out.write(b, 0, b.size)
        }
    }
    return out.toByteArray().toString(Charsets.UTF_8)
}

/**
 * Web `normalizeLocalPath` with the workspace root as the base: backslashes
 * become slashes, `.`/`..` collapse lexically, and `..` past the root is null.
 * Absolute targets keep their leading `/` (or Windows drive) so the
 * containment check can see it; relative targets come back relative.
 */
internal fun normalizeLocalPath(target: String): String? {
    val normalized = target.replace('\\', '/')
    val drive = WINDOWS_DRIVE.find(normalized)?.value
    val absolute = normalized.startsWith('/') || drive != null
    val parts = ArrayList<String>()
    drive?.let { parts += it }
    for (part in normalized.split('/')) {
        if (part.isEmpty() || part == "." || part == drive) continue
        if (part == "..") {
            if (parts.size <= (if (drive != null) 1 else 0)) return null
            parts.removeAt(parts.size - 1)
            continue
        }
        parts += part
    }
    val joined = parts.joinToString("/")
    return when {
        drive != null -> joined
        absolute -> "/$joined"
        else -> joined.ifEmpty { null }
    }
}

private val WINDOWS_ABS = Regex("""^[A-Za-z]:[\\/]""")
private val WINDOWS_DRIVE = Regex("""^[A-Za-z](?=/)""")

/** Web `isWithinWorkspace`: lexical containment, root-boundary aware. */
internal fun isWithinWorkspace(path: String, root: String): Boolean {
    val target = normalizeLocalPath(path) ?: return false
    val base = normalizeLocalPath(root) ?: return false
    if (base == "/") return target.startsWith("/")
    return target == base || target.startsWith("$base/")
}

// ── Inline spec (placeholder key + load target) ──────────────────────────────

/** Placeholder key prefix for markdown inline images inside one [androidx.compose.ui.text.Text]. */
internal const val INLINE_IMAGE_ID_PREFIX = "hapi-md-img"

/** Alternate text appended with the placeholder when the image has no alt. */
internal const val INLINE_IMAGE_ALT_FALLBACK = "[image]"

/** Byte cap for a workspace-file image (web `MAX_MARKDOWN_IMAGE_BYTES`; the hub caps reads at 10 MiB). */
internal const val MAX_MARKDOWN_IMAGE_BYTES: Long = 10L * 1024 * 1024

/** One renderable inline image: placeholder id, alt text, resolved target. */
internal data class MarkdownInlineImageSpec(
    val id: String,
    val alt: String,
    /** Load target: an absolute remote URL, or null for a workspace file ([path]). */
    val url: String?,
    /** Workspace-relative path for a session-file image; null for remote images. */
    val path: String?,
) {
    /** True → remote image fetched by the default (credential-less) loader. */
    val remote: Boolean get() = url != null

    /**
     * Coil `(loader, model)` pair for this spec. Workspace files need both the
     * session-file loader and the open session; if either is missing the spec
     * degrades to a request that settles on Coil's error state instead of
     * hitting the network with a bogus URL.
     */
    fun loadTarget(media: ChatMedia, remoteLoader: ImageLoader): LoadTarget {
        if (remote) return LoadTarget(remoteLoader, url)
        val sessionId = media.sessionId
        val sessionLoader = media.sessionFileImageLoader
        return if (path != null && sessionId != null && sessionLoader != null) {
            LoadTarget(sessionLoader, SessionImageRequest(sessionId, path))
        } else {
            LoadTarget(remoteLoader, null)
        }
    }

    class LoadTarget(val loader: ImageLoader, val model: Any?)
}

/**
 * Build the spec for one markdown image node, or null when it must degrade to
 * the classified-link fallback: denied/unrenderable src, a workspace-file src
 * without a session file reader (previews, tests) or outside the workspace.
 */
internal fun markdownInlineImageSpec(
    destination: String,
    alt: String,
    ordinal: Int,
    workspacePath: String? = null,
    canReadSessionFile: Boolean = false,
): MarkdownInlineImageSpec? {
    return when (val src = resolveMarkdownImageSrc(destination, workspacePath, canReadSessionFile)) {
        is MarkdownImageSrc.Absolute -> MarkdownInlineImageSpec(
            id = "$INLINE_IMAGE_ID_PREFIX:$ordinal",
            alt = alt,
            url = src.url,
            path = null,
        )
        is MarkdownImageSrc.SessionFile -> MarkdownInlineImageSpec(
            id = "$INLINE_IMAGE_ID_PREFIX:$ordinal",
            alt = alt,
            url = null,
            path = src.path,
        )
        null -> null
    }
}

/** Alt text = the image node's inline children concatenated (web `alt` attribute). */
internal fun imageAltText(node: Image): String {
    val sb = StringBuilder()
    fun walk(from: Node?) {
        var child = from?.firstChild
        while (child != null) {
            when (child) {
                is MdText -> sb.append(child.literal.orEmpty())
                is Code -> sb.append(child.literal.orEmpty())
            }
            walk(child)
            child = child.next
        }
    }
    walk(node)
    return sb.toString().trim()
}

// ── Inline content assembly ──────────────────────────────────────────────────

/**
 * Placeholder box height as a fraction of the column width. AnnotatedString
 * placeholders cannot resize after layout, so one fixed aspect reserves space
 * and [ContentScale.Inside] letterboxes the bitmap inside it.
 *
 * web 同构/分歧: the web `<img>` settles at its natural size capped by
 * `max-w-full` with no height constraint; native reserves a fixed 3:4 box
 * (the transparent letterbox doubles as the web `my-3` spacing).
 */
private const val INLINE_IMAGE_BOX_ASPECT = 3f / 4f

/** Width used when the incoming constraints are unbounded (intrinsic measurement). */
private val INLINE_IMAGE_UNBOUNDED_WIDTH = 320.dp

/** Map of placeholder id → inline content for one image-bearing [androidx.compose.ui.text.Text]. */
internal fun markdownImageInlineContent(
    specs: List<MarkdownInlineImageSpec>,
    maxWidth: Dp,
    density: Density,
    media: ChatMedia,
): Map<String, InlineTextContent> {
    val width = if (maxWidth.isFinite) maxWidth else INLINE_IMAGE_UNBOUNDED_WIDTH
    val widthSp = with(density) { width.toSp() }
    val heightSp = with(density) { (width * INLINE_IMAGE_BOX_ASPECT).toSp() }
    return specs.associate { spec ->
        spec.id to InlineTextContent(
            placeholder = Placeholder(
                width = widthSp,
                height = heightSp,
                placeholderVerticalAlign = PlaceholderVerticalAlign.Bottom,
            ),
        ) {
            InlineMarkdownImage(spec = spec, media = media, modifier = Modifier.fillMaxSize())
        }
    }
}

// ── Workspace-file images (web `api.readSessionFile` parity) ────────────────

/**
 * Coil request data for a markdown image that points at a workspace file of
 * the open session. Fetched by [SessionImageFetcher] through the authed
 * session file API; the `path`/`sessionId` pair is the memory-cache key.
 */
internal data class SessionImageRequest(
    val sessionId: String,
    val path: String,
    val maxBytes: Long = MAX_MARKDOWN_IMAGE_BYTES,
)

/** Coil key for [SessionImageRequest]: one cache entry per session file. */
internal class SessionImageKeyer : Keyer<SessionImageRequest> {
    override fun key(data: SessionImageRequest, options: Options): String =
        "hapi-session-image:${data.sessionId}:${data.path}"
}

/**
 * Reads a workspace file through the session file API and hands the bytes to
 * Coil's decoders (web: `api.readSessionFile(sessionId, path, 10MB)` → data
 * URL). Transport errors and RPC failures (`success: false`, missing file,
 * over the cap) surface as a Coil error, which the inline renderer shows as
 * its failure state — never as a bogus image.
 */
internal class SessionImageFetcher(
    private val data: SessionImageRequest,
    private val options: Options,
    private val read: suspend (sessionId: String, path: String, maxBytes: Long) -> ByteArray?,
) : Fetcher {
    override suspend fun fetch(): FetchResult {
        val bytes = read(data.sessionId, data.path, data.maxBytes)
            ?: throw FileNotFoundException("Session image ${data.path} could not be read")
        val mimeType = markdownImageMimeType(data.path)
        val source = ImageSource(
            source = Buffer().write(bytes),
            context = options.context,
        )
        return SourceResult(
            source = source,
            mimeType = mimeType,
            dataSource = DataSource.NETWORK,
        )
    }

    class Factory(
        private val read: suspend (sessionId: String, path: String, maxBytes: Long) -> ByteArray?,
    ) : Fetcher.Factory<SessionImageRequest> {
        override fun create(data: SessionImageRequest, options: Options, imageLoader: ImageLoader): Fetcher =
            SessionImageFetcher(data, options, read)
    }
}

// ── Intrinsic-safe sizing boundary ───────────────────────────────────────────

/**
 * Width intrinsic answer for an image-bearing span: every image reserves its
 * unbounded box width (the same width [markdownImageInlineContent] falls back
 * to when constraints are unbounded). Consumers cap it — TableGrid caps columns
 * at 320.dp — so over-reporting per image is the safe direction.
 */
internal fun intrinsicImageSpanWidthPx(imageCount: Int, density: Density): Int =
    with(density) { INLINE_IMAGE_UNBOUNDED_WIDTH.roundToPx() } * imageCount

/**
 * Height intrinsic answer at the given available width: every image reserves
 * its fixed-aspect box ([INLINE_IMAGE_BOX_ASPECT]) of the width it would be
 * measured at, capped at the unbounded fallback width.
 *
 * Degraded by construction: text lines around the images are not included and
 * the width is capped, so it UNDER-estimates the real height — a container
 * that pins itself to this answer (`height(IntrinsicSize.Min)`) gets an image
 * spilling out of it, which is exactly what the expanded reasoning block did
 * before its bar became a drawBehind. Nothing in the markdown tree consumes
 * height intrinsics today (TableGrid only asks width); keep it that way or
 * make this answer an upper bound first.
 */
internal fun intrinsicImageSpanHeightPx(availableWidth: Int, imageCount: Int, density: Density): Int {
    val capped = with(density) { INLINE_IMAGE_UNBOUNDED_WIDTH.roundToPx() }
    val width = if (availableWidth == Constraints.Infinity || availableWidth < 0) capped else availableWidth.coerceAtMost(capped)
    val perImage = ceil(width * INLINE_IMAGE_BOX_ASPECT).toInt()
    return perImage * imageCount
}

/**
 * Intrinsic-safe sizing boundary around the image-bearing subcompose.
 *
 * BoxWithConstraints is a [androidx.compose.ui.layout.SubcomposeLayout], whose
 * measure policy is a NoIntrinsicsMeasurePolicy — any intrinsic query reaching
 * it throws IllegalStateException during layout. Two markdown containers do
 * exactly that: TableGrid sizes columns with `maxIntrinsicWidth` on cells, and
 * blockquote content used to sit under `height(IntrinsicSize.Min)`. This
 * pass-through [Layout] answers those queries itself (degraded constants
 * above) so the subcompose only ever sees real measure passes; its normal
 * measurement is a straight pass-through of the incoming constraints.
 */
@Composable
internal fun IntrinsicSafeImageSpan(
    imageCount: Int,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier, measurePolicy = imageSpanMeasurePolicy(imageCount))
}

private fun imageSpanMeasurePolicy(imageCount: Int): MeasurePolicy = object : MeasurePolicy {
    override fun MeasureScope.measure(measurables: List<Measurable>, constraints: Constraints): MeasureResult {
        val placeable = measurables.single().measure(constraints)
        return layout(placeable.width, placeable.height) { placeable.place(0, 0) }
    }

    override fun IntrinsicMeasureScope.minIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int): Int =
        intrinsicImageSpanWidthPx(imageCount, this)

    override fun IntrinsicMeasureScope.maxIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int): Int =
        intrinsicImageSpanWidthPx(imageCount, this)

    override fun IntrinsicMeasureScope.minIntrinsicHeight(measurables: List<IntrinsicMeasurable>, width: Int): Int =
        intrinsicImageSpanHeightPx(width, imageCount, this)

    override fun IntrinsicMeasureScope.maxIntrinsicHeight(measurables: List<IntrinsicMeasurable>, width: Int): Int =
        intrinsicImageSpanHeightPx(width, imageCount, this)
}

// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * One inline markdown image rendered with Coil. Remote srcs go through the
 * process-default loader without hub credentials (the web sends none);
 * workspace-file srcs go through [ChatMedia.sessionFileImageLoader], whose
 * session-file fetcher reads the bytes over the authed API (web:
 * `api.readSessionFile` → data URL). Loading shows a quiet tonal placeholder;
 * failure shows a tappable retry label (a fresh `key(attempt)` composition
 * re-runs the request).
 *
 * web 同构/分歧: the web's markdown `<img>` is bare (no loading/failure UI —
 * broken images just vanish); native surfaces both states because Coil's
 * async pipeline would otherwise render an empty hole.
 */
@Composable
internal fun InlineMarkdownImage(
    spec: MarkdownInlineImageSpec,
    media: ChatMedia,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val remoteLoader = context.imageLoader
    // Resolve the load target once per spec: remote URL on the default loader,
    // or a session-file request on the session-file loader. A spec with a
    // workspace path but no loader (degraded composition) never gets here —
    // the spec builder already returned null.
    val target = remember(spec, media, remoteLoader) { spec.loadTarget(media, remoteLoader) }
    val colors = MaterialTheme.hapi
    // Coil applies the contentDescription only in its default success content;
    // the custom loading/error states below announce the alt themselves.
    val description = spec.alt.ifBlank { null }
    var attempt by remember(spec.id) { mutableStateOf(0) }
    key(attempt) {
        SubcomposeAsyncImage(
            model = target.model,
            imageLoader = target.loader,
            contentDescription = description,
            contentScale = ContentScale.Inside,
            modifier = modifier,
        ) {
            when (painter.state) {
                is AsyncImagePainter.State.Error -> Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.codeBackground)
                        .clickable { attempt += 1 }
                        .semantics { description?.let { contentDescription = it } },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.chat_markdown_image_failed),
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.hint,
                        textAlign = TextAlign.Center,
                    )
                }
                is AsyncImagePainter.State.Success -> SubcomposeAsyncImageContent(
                    modifier = Modifier.fillMaxSize().clip(RoundedCornerShape(12.dp)),
                )
                else -> Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.codeBackground)
                        .semantics { description?.let { contentDescription = it } },
                )
            }
        }
    }
}
