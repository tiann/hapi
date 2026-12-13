package app.hapi.companion.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.isFinite
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownFileAssets
import coil.compose.AsyncImagePainter
import coil.compose.SubcomposeAsyncImage
import coil.compose.SubcomposeAsyncImageContent
import coil.imageLoader
import org.commonmark.node.Code
import org.commonmark.node.Image
import org.commonmark.node.Node
import java.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.coroutines.cancellation.CancellationException
import org.commonmark.node.Text as MdText

// ── src routing (web `denyOnlyTransform` parity) ─────────────────────────────

/**
 * A markdown image src the inline renderer can actually load. Classification
 * mirrors the web's `denyOnlyTransform` (`markdown-text.tsx`): scheme-less
 * srcs pass through as relative, deny-listed schemes are stripped, and only
 * `http`/`https` are renderable images.
 *
 * web 同构/分歧:
 * - Relative srcs pass through unchanged (web resolves them against the page
 *   origin unauthenticated, which 401s on private routes; native resolves them
 *   against the hub origin through the authed [ChatMedia] loader instead).
 * - Protocol-relative `//host/x` classifies as relative like the web, but is
 *   hub-joined (and fails safe) instead of being dispatched cross-origin.
 * - `data:` srcs are rejected exactly like the web strips them (a known
 *   upstream limitation); `mailto:`/`irc:`/custom schemes degrade to the
 *   classified-link fallback instead of a browser-broken `<img>`.
 */
internal sealed interface MarkdownImageSrc {
    /** Absolute `http(s)` URL; loaded without hub credentials (web sends none). */
    data class Absolute(val url: String) : MarkdownImageSrc

    /** Scheme-less src; resolved against the hub origin with auth injection. */
    data class Relative(val path: String) : MarkdownImageSrc
}

/** Resolve a markdown image destination; null degrades to the link fallback. */
internal fun resolveMarkdownImageSrc(destination: String): MarkdownImageSrc? {
    val trimmed = destination.trim()
    if (trimmed.isEmpty()) return null
    if (!HrefPolicy.hasScheme(trimmed)) return MarkdownImageSrc.Relative(trimmed)
    return when (HrefPolicy.normalizedScheme(trimmed)) {
        "http", "https" -> MarkdownImageSrc.Absolute(trimmed)
        // Deny-listed schemes (javascript/data/vbscript/file) plus everything
        // a browser could not render as an image either (mailto/irc/custom).
        else -> null
    }
}

// ── Inline spec (placeholder key + load target) ──────────────────────────────

/** Placeholder key prefix for markdown inline images inside one [androidx.compose.ui.text.Text]. */
internal const val INLINE_IMAGE_ID_PREFIX = "hapi-md-img"

/** Alternate text appended with the placeholder when the image has no alt. */
internal const val INLINE_IMAGE_ALT_FALLBACK = "[image]"

/** One renderable inline image: placeholder id, alt text, resolved URL, loader routing. */
internal data class MarkdownInlineImageSpec(
    val id: String,
    val alt: String,
    val url: String,
    /** True → hub-origin src, must go through the authed [ChatMedia] loader. */
    val authed: Boolean,
    /**
     * Non-null ⇒ [url] is a session-workspace path: read it through the
     * authed files route and paint the bytes as a `data:` URL (web
     * `markdown-image.tsx`), instead of guessing a hub URL for it.
     */
    val workspacePath: String? = null,
) {
    /** Key of this picture's intrinsic shape in [MarkdownImageAspects]. */
    val modelKey: String get() = workspacePath?.let { "$WORKSPACE_ASPECT_PREFIX$it" } ?: url
}

/** Namespace for a workspace src's aspect entry, so a path never collides with a URL. */
private const val WORKSPACE_ASPECT_PREFIX = "workspace:"

/**
 * Build the spec for one markdown image node, or null when it must degrade to
 * the classified-link fallback: denied/unrenderable src, a workspace-looking
 * src every route refuses, or a relative src without both a reader and a live
 * hub resolver (previews, tests).
 *
 * web 同构/分歧: the web renders every surviving `<img>` src as-is with no
 * credentials; native additionally refuses relative srcs it cannot auth-load
 * rather than emitting a request that is guaranteed to 401. With
 * [hasWorkspaceReader] (the chat surface), a relative src naming a workspace
 * image is read from the session's own files — the web's `ChatMarkdownImage`
 * path — so it renders without inventing a hub URL; [hubMediaUrl] keeps
 * serving the srcs that are not workspace images (hub routes, `//host/x`).
 */
internal fun markdownInlineImageSpec(
    destination: String,
    alt: String,
    ordinal: Int,
    hubMediaUrl: (path: String) -> String? = { null },
    hasAuthedLoader: Boolean = false,
    hasWorkspaceReader: Boolean = false,
): MarkdownInlineImageSpec? {
    return when (val src = resolveMarkdownImageSrc(destination)) {
        is MarkdownImageSrc.Absolute -> MarkdownInlineImageSpec(
            id = "$INLINE_IMAGE_ID_PREFIX:$ordinal",
            alt = alt,
            url = src.url,
            authed = false,
        )
        is MarkdownImageSrc.Relative -> {
            if (hasWorkspaceReader && isWorkspaceImagePath(src.path)) {
                MarkdownInlineImageSpec(
                    id = "$INLINE_IMAGE_ID_PREFIX:$ordinal",
                    alt = alt,
                    url = src.path,
                    // The read rides the authed files route, not the image loader.
                    authed = false,
                    workspacePath = src.path,
                )
            } else {
                if (!hasAuthedLoader) return null
                val url = hubMediaUrl(src.path) ?: return null
                MarkdownInlineImageSpec(
                    id = "$INLINE_IMAGE_ID_PREFIX:$ordinal",
                    alt = alt,
                    url = url,
                    authed = true,
                )
            }
        }
        null -> null
    }
}

/**
 * True when a scheme-less src names a file a session workspace could hold: an
 * image by extension, and not a protocol-relative `//host/x` (which is another
 * origin's picture, hub-joined rather than read as a path).
 */
internal fun isWorkspaceImagePath(path: String): Boolean {
    if (path.startsWith("//")) return false
    return MarkdownFileAssets.imageMimeType(stripSrcMeta(path)) != null
}

/** Web `stripHrefMeta`: everything before the first `#` or `?`. */
private fun stripSrcMeta(value: String): String {
    val cut = listOf(value.indexOf('#'), value.indexOf('?')).filter { it >= 0 }.minOrNull()
    return if (cut == null) value else value.substring(0, cut)
}

/** Decode the hub's base64 into Coil's byte-array model (Coil 2 doesn't fetch `data:` URIs). */
internal suspend fun markdownWorkspaceImageBytes(
    path: String,
    read: suspend (path: String) -> String?,
): ByteArray? {
    if (MarkdownFileAssets.imageMimeType(stripSrcMeta(path)) == null) return null
    val encoded = try {
        read(path)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    } ?: return null
    // Leave room for common wrapping of MIME base64, without allocating an unbounded buffer.
    if (encoded.length.toLong() > MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES * 2) return null
    return withContext(Dispatchers.Default) {
        val bytes = try {
            Base64.getMimeDecoder().decode(encoded)
        } catch (_: IllegalArgumentException) {
            return@withContext null
        }
        bytes.takeIf { it.isNotEmpty() && it.size.toLong() <= MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES }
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

// ── Gallery (web `galleryId="chat-markdown-images"`) ─────────────────────────

/**
 * One markdown image a viewer can page through: the placeholder id the inline
 * run carries, what to load, and what to call it.
 *
 * web 同构/分歧: the web's gallery is the set of `[data-image-preview-trigger]`
 * buttons sharing `galleryId` in DOM order (`ImagePreview.tsx:93-112`), read at
 * click time. There is no DOM here, so the list is collected from the parsed
 * document instead — the same document order, and stable while the document
 * streams (an appended paragraph can only add to the tail).
 */
internal data class MarkdownImageEntry(
    /** Placeholder id inside its own text run ([MarkdownInlineImageSpec.id]) — the tap's key. */
    val id: String,
    /** Document-order position across the whole markdown segment, from 0. */
    val index: Int,
    val alt: String,
    val url: String,
    /** True → hub-origin src, must go through the authed [ChatMedia] loader. */
    val authed: Boolean,
    /** Web `markdownImageFileName`: the src's basename, else the alt, else "Image". */
    val fileName: String,
    /**
     * Non-null ⇒ the picture is a session-workspace file, read into bytes
     * ([markdownWorkspaceImageBytes]); until that read lands
     * there is no model to show, so the gallery waits for it
     * ([markdownGalleryEntries]).
     */
    val workspacePath: String? = null,
) {
    /** Web `label`: the alt text when it says something, else the file name. */
    val label: String get() = alt.ifBlank { fileName }
}

/**
 * Web `markdownImageFileName` (`markdown-image.tsx:49-65`): the candidate path
 * minus query/fragment, back-slashes folded, then its basename — percent-decoded
 * where that is possible — falling back to the alt text and finally to "Image".
 */
internal fun markdownImageFileName(url: String, alt: String): String {
    val withoutMeta = url.substringBefore('#').substringBefore('?')
    val normalized = withoutMeta.replace('\\', '/')
    val basename = normalized.substringAfterLast('/')
    val decoded = runCatching { java.net.URLDecoder.decode(basename, "UTF-8") }.getOrNull()
    return decoded?.takeIf { it.isNotBlank() }
        ?: basename.takeIf { it.isNotBlank() }
        ?: alt.trim().takeIf { it.isNotEmpty() }
        ?: "Image"
}

/** Classify only indexed image nodes, in the document order established by [indexMarkdownDocument]. */
internal fun markdownImageEntries(
    imageOrdinals: Map<Image, Int>,
    hubMediaUrl: (path: String) -> String? = { null },
    hasAuthedLoader: Boolean = false,
    hasWorkspaceReader: Boolean = false,
): List<MarkdownImageEntry> {
    MarkdownGalleryQueries.record()
    return imageOrdinals.entries.mapNotNull { (node, ordinal) ->
        val alt = imageAltText(node)
        val destination = node.destination.orEmpty()
        val spec = markdownInlineImageSpec(
            destination = destination,
            alt = alt,
            ordinal = ordinal,
            hubMediaUrl = hubMediaUrl,
            hasAuthedLoader = hasAuthedLoader,
            hasWorkspaceReader = hasWorkspaceReader,
        ) ?: return@mapNotNull null
        MarkdownImageEntry(
            id = spec.id,
            index = ordinal,
            alt = alt,
            url = spec.url,
            authed = spec.authed,
            fileName = markdownImageFileName(
                url = (resolveMarkdownImageSrc(destination) as? MarkdownImageSrc.Relative)?.path ?: spec.url,
                alt = alt,
            ),
            workspacePath = spec.workspacePath,
        )
    }
}

/** Test seam: a closed gallery never even classifies the prepared image entries. */
internal object MarkdownGalleryQueries {
    private val count = java.util.concurrent.atomic.AtomicLong()

    fun record() {
        count.incrementAndGet()
    }

    fun reset() {
        count.set(0)
    }

    fun total(): Long = count.get()
}

/**
 * The entries a viewer can actually page through: everything with a URL of its
 * own, plus the workspace pictures whose read already produced bytes.
 * A workspace picture that failed to read renders as its link and is not a
 * preview trigger, so leaving it out keeps the viewer's positions aligned with
 * the placeholders a tap can come from.
 */
internal fun markdownGalleryEntries(
    entries: List<MarkdownImageEntry>,
    workspaceBytes: Map<String, ByteArray>,
): List<MarkdownImageEntry> = entries.filter { entry ->
    entry.workspacePath == null || workspaceBytes.containsKey(entry.id)
}

/** Where a tapped placeholder sits in its segment's gallery (-1 when it has none). */
internal fun markdownImageIndex(entries: List<MarkdownImageEntry>, id: String?): Int {
    if (id == null) return -1
    return entries.indexOfFirst { it.id == id }
}

/**
 * The open preview of one markdown segment: which entry the reader tapped, or
 * none. Hoisted above the blocks (into [Markdown]) so every image of the
 * segment shares one gallery and one viewer; the tapped entry is held by id
 * rather than position, so a document that grows under an open viewer keeps
 * showing the same picture ([markdownImageIndex] re-resolves it).
 */
@Stable
internal data class MarkdownGalleryRequest(val id: String, val workspaceBytes: ByteArray?)

internal class MarkdownImageGalleryState {
    var request by mutableStateOf<MarkdownGalleryRequest?>(null)
        private set

    fun open(id: String, workspaceBytes: ByteArray?) {
        request = MarkdownGalleryRequest(id, workspaceBytes)
    }

    fun close() {
        request = null
    }
}

internal val LocalMarkdownImageGallery = staticCompositionLocalOf<MarkdownImageGalleryState?> { null }

// ── Intrinsic shape of a picture ─────────────────────────────────────────────

/**
 * Height ÷ width of the box a markdown image reserves when nothing says how
 * tall the picture is: 3:4, the shape the inline renderer has always used.
 * AnnotatedString placeholders cannot resize after layout, so this one number
 * is the room a picture gets before its decode lands.
 */
internal const val INLINE_IMAGE_FALLBACK_ASPECT = 3f / 4f

/** Widest box a picture may claim (6:1 panorama): past this it letterboxes. */
internal const val INLINE_IMAGE_MIN_ASPECT = 1f / 6f

/** Tallest box a picture may claim (3:1 scrollshot): past this it letterboxes. */
internal const val INLINE_IMAGE_MAX_ASPECT = 3f

/**
 * The box aspect for [aspect] (a decoded picture's height ÷ width): the
 * picture's own shape inside the transcript's sane bounds, else the 3:4
 * default for an image nothing has decoded yet and for one that failed.
 */
internal fun markdownImageBoxAspect(aspect: Float?): Float {
    if (aspect == null || !aspect.isFinite() || aspect <= 0f) return INLINE_IMAGE_FALLBACK_ASPECT
    return aspect.coerceIn(INLINE_IMAGE_MIN_ASPECT, INLINE_IMAGE_MAX_ASPECT)
}

/**
 * The intrinsic shapes this process has decoded, keyed by image model
 * ([MarkdownInlineImageSpec.modelKey]).
 *
 * Read when a span's placeholders are built, written when a picture's decode
 * settles: a picture coming back into view (scroll, re-entry, a re-streamed
 * message) then reserves its real shape on the first frame instead of the 3:4
 * default — which is what keeps a transcript from jumping as it fills. A box
 * already laid out is not resized by a later record: the placeholder aspect is
 * a snapshot taken at build time, so the only thing a decode can change is the
 * *next* time that span is composed. Plain (not snapshot) state on purpose —
 * the cache must not recompose anything by itself.
 */
internal class MarkdownImageAspects {
    // Bounded: a long-lived process sees unbounded distinct pictures, and a
    // shape it has forgotten only costs the 3:4 default it had before.
    private val aspects = object : LinkedHashMap<String, Float>(64, 0.75f, false) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Float>?): Boolean =
            size > MAX_ENTRIES
    }

    /** The recorded aspect for [key], or null while nothing has decoded it. */
    fun aspectFor(key: String): Float? = synchronized(aspects) { aspects[key] }

    /** Record a decoded picture's pixel size; a degenerate size is ignored. */
    fun record(key: String, width: Float, height: Float) {
        if (!width.isFinite() || !height.isFinite() || width <= 0f || height <= 0f) return
        synchronized(aspects) { aspects[key] = height / width }
    }

    /** Record a decoded picture's intrinsic [size] (a Coil painter's, at rest). */
    fun record(key: String, size: Size) = record(key, size.width, size.height)

    private companion object {
        /** Roughly the pictures a few long transcripts hold on screen. */
        const val MAX_ENTRIES = 512
    }
}

/**
 * Process-wide on purpose: a LazyColumn cell that leaves the composition must
 * not take what it learned about its pictures with it.
 */
internal val DefaultMarkdownImageAspects = MarkdownImageAspects()

/** The aspect cache the current markdown segment reads (tests substitute their own). */
internal val LocalMarkdownImageAspects = staticCompositionLocalOf { DefaultMarkdownImageAspects }

// ── Inline content assembly ──────────────────────────────────────────────────

/** A markdown picture's corners — the same rounding the code blocks and tables around it use. */
private val MarkdownImageRadius = 14.dp

/** Width used when the incoming constraints are unbounded (intrinsic measurement). */
private val INLINE_IMAGE_UNBOUNDED_WIDTH = 320.dp

/** Map of placeholder id → inline content for one image-bearing [androidx.compose.ui.text.Text]. */
internal fun markdownImageInlineContent(
    specs: List<MarkdownInlineImageSpec>,
    maxWidth: Dp,
    density: Density,
    media: ChatMedia,
    aspects: MarkdownImageAspects? = null,
): Map<String, InlineTextContent> {
    val width = if (maxWidth.isFinite) maxWidth else INLINE_IMAGE_UNBOUNDED_WIDTH
    val widthSp = with(density) { width.toSp() }
    return specs.associate { spec ->
        // A picture this process already decoded keeps its own shape (web: the
        // `<img>`'s natural size); every other one — not decoded yet, or failed —
        // keeps the 3:4 default. Read here, once, so the box never moves under
        // the reader while the message is on screen.
        val aspect = markdownImageBoxAspect(aspects?.aspectFor(spec.modelKey))
        val heightSp = with(density) { (width * aspect).toSp() }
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

// ── Rendering ────────────────────────────────────────────────────────────────

/**
 * One inline markdown image rendered with Coil through `LocalChatMedia`
 * (mirrors `GeneratedImageBlockView`'s loader usage). Loading shows a quiet
 * tonal placeholder; failure shows a tappable retry label (a fresh
 * `key(attempt)` composition re-runs the request). A loaded image is a
 * `cursor-zoom-in` trigger like the web's (web `markdown-image.tsx:153` →
 * `ImagePreview`'s button): tapping it opens the segment's gallery at this
 * picture, with ←/→ paging through the rest.
 *
 * A workspace src ([MarkdownInlineImageSpec.workspacePath]) has no URL to
 * retry: it is read from the session's own files once
 * ([markdownWorkspaceImageBytes]) and, when that read fails or 404s, the
 * placeholder becomes the image's link — the web `markdownImageFallback`
 * (`markdown-image.tsx:36-51`) that says the picture is unavailable and still
 * takes the reader to its source.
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
    val aspects = LocalMarkdownImageAspects.current
    val workspacePath = spec.workspacePath
    val reader = media.readWorkspaceImageContent
    if (workspacePath != null) {
        val state by produceState<WorkspaceImageState>(
            initialValue = WorkspaceImageState.Loading,
            workspacePath,
            reader,
        ) {
            val read = reader
            value = when {
                read == null -> WorkspaceImageState.Failed
                else -> markdownWorkspaceImageBytes(workspacePath, read)
                    ?.let { WorkspaceImageState.Ready(it) }
                    ?: WorkspaceImageState.Failed
            }
        }
        when (val settled = state) {
            is WorkspaceImageState.Ready -> MarkdownImageBox(
                spec = spec,
                // A byte model is decoded locally, even with the hub loader (which supports SVG and GIF).
                model = settled.bytes,
                loader = media.imageLoader ?: LocalContext.current.imageLoader,
                aspects = aspects,
                modifier = modifier,
            )
            WorkspaceImageState.Failed -> WorkspaceImageLinkFallback(spec = spec, modifier = modifier)
            WorkspaceImageState.Loading -> WorkspaceImageBoxPlaceholder(modifier = modifier)
        }
        return
    }
    // Authed (hub-relative) srcs must go through the JWT loader; absolute URLs
    // use the process-default loader so the hub token is never attached to a
    // third-party host (the web sends no headers either).
    val loader = (if (spec.authed) media.imageLoader else null) ?: LocalContext.current.imageLoader
    MarkdownImageBox(spec = spec, model = spec.url, loader = loader, aspects = aspects, modifier = modifier)
}

/** What a workspace src's one read settled on. */
private sealed interface WorkspaceImageState {
    data object Loading : WorkspaceImageState
    data class Ready(val bytes: ByteArray) : WorkspaceImageState
    data object Failed : WorkspaceImageState
}

/** The tonal box a picture occupies before anything of it has arrived. */
@Composable
private fun WorkspaceImageBoxPlaceholder(modifier: Modifier) {
    Box(
        modifier = modifier
            .fillMaxSize()
            .clip(RoundedCornerShape(MarkdownImageRadius))
            .background(MaterialTheme.hapi.codeBackground),
    )
}

/**
 * The picture could not be read: the placeholder turns into its own link, so
 * the reader still reaches the file the markdown pointed at (web
 * `markdownHrefPolicy` classification decides whether it is worth a tap).
 */
@Composable
private fun WorkspaceImageLinkFallback(spec: MarkdownInlineImageSpec, modifier: Modifier) {
    val handler = LocalMarkdownLinkHandler.current
    val colors = MaterialTheme.hapi
    val label = spec.alt.ifBlank { markdownImageFileName(url = spec.url, alt = spec.alt) }
    val decision = HrefPolicy.classify(spec.url)
    val clickable = decision is HrefDecision.Allowed || decision is HrefDecision.ConfirmFirst
    Box(
        modifier = modifier
            .fillMaxSize()
            .clip(RoundedCornerShape(MarkdownImageRadius))
            .background(colors.codeBackground)
            .then(if (clickable) Modifier.clickable { handler.onUrl(spec.url, decision) } else Modifier),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = if (clickable) colors.link else colors.hint,
            textAlign = TextAlign.Center,
        )
    }
}

/**
 * The picture itself: Coil through [loader], a retry label when the load
 * fails, and — on the first frame that has the bitmap — the record of its
 * intrinsic shape in [aspects], so the next time this span is built its
 * placeholder is the picture's own shape.
 */
@Composable
private fun MarkdownImageBox(
    spec: MarkdownInlineImageSpec,
    model: Any,
    loader: coil.ImageLoader,
    aspects: MarkdownImageAspects?,
    modifier: Modifier,
) {
    val colors = MaterialTheme.hapi
    val gallery = LocalMarkdownImageGallery.current
    val openLabel = stringResource(R.string.chat_markdown_image_open)
    var attempt by remember(spec.id) { mutableStateOf(0) }
    key(attempt) {
        SubcomposeAsyncImage(
            model = model,
            imageLoader = loader,
            contentDescription = spec.alt.ifBlank { null },
            contentScale = ContentScale.Inside,
            modifier = modifier,
        ) {
            val loaded = painter.state as? AsyncImagePainter.State.Success
            LaunchedEffect(spec.modelKey, loaded) {
                if (loaded != null) aspects?.record(spec.modelKey, loaded.painter.intrinsicSize)
            }
            when (painter.state) {
                is AsyncImagePainter.State.Error -> Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(MarkdownImageRadius))
                        .background(colors.codeBackground)
                        .clickable { attempt += 1 },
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
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(MarkdownImageRadius))
                        // Only a picture that loaded is a preview trigger (the
                        // web disables its button until `onLoad` too).
                        .then(
                            if (gallery == null) Modifier
                            else Modifier.clickable(onClickLabel = openLabel) { gallery.open(spec.id, model as? ByteArray) },
                        ),
                )
                else -> Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(MarkdownImageRadius))
                        .background(colors.codeBackground),
                )
            }
        }
    }
}

/**
 * The segment's gallery as the viewer wants it: every entry with the loader its
 * src needs (authed → the hub's credential loader, absolute → the process default,
 * workspace → the byte array already delivered by its read), in document order.
 * Not composable, so the caller can keep it behind a `remember` keyed on the
 * entries.
 */
internal fun markdownGalleryImages(
    entries: List<MarkdownImageEntry>,
    media: ChatMedia,
    fallbackLoader: coil.ImageLoader?,
    workspaceBytes: Map<String, ByteArray> = emptyMap(),
): List<ZoomableImage> = entries.mapNotNull { entry ->
    val workspaceModel = entry.workspacePath?.let { workspaceBytes[entry.id] }
    val model = workspaceModel ?: entry.url
    if (entry.workspacePath != null && workspaceModel == null) return@mapNotNull null
    ZoomableImage(
        content = ZoomableImageContent.Loaded(
            model = model,
            imageLoader = when {
                workspaceModel != null -> media.imageLoader
                entry.authed -> media.imageLoader ?: fallbackLoader
                else -> null
            },
        ),
        fileName = entry.fileName,
    )
}
