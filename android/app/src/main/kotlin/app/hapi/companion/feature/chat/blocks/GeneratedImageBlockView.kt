package app.hapi.companion.feature.chat.blocks

import android.content.ActivityNotFoundException
import android.content.Intent
import android.media.MediaPlayer
import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.components.HapiImageGlyph
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.companion.ui.components.rememberPulseAlpha
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.GeneratedImageBlock
import coil.compose.AsyncImage
import coil.compose.AsyncImagePainter
import coil.network.HttpException
import coil.request.ImageRequest
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * One hub-generated media block (`generated-image` on the wire; the hub
 * endpoint serves any mime). Intent routing is the web's: `video/…` / `audio/…`
 * get players, `image/…` or a null mime keep the image treatment — SVG
 * documents included, via the loader's `SvgDecoder`, tap opens the shared
 * zoomable viewer — everything else is a file card. Non-image media never
 * downloads on its own — the web comment "Non-image media can be tens of MB;
 * wait for explicit user intent" is the rule here too, so those kinds show a
 * Load/Prepare button first (web report §3 / G3-G14).
 */
@Composable
fun GeneratedImageBlockView(block: GeneratedImageBlock, modifier: Modifier = Modifier) {
    when (generatedMediaKind(block.mimeType)) {
        GeneratedMediaKind.IMAGE -> GeneratedImageCardContent(block, modifier)
        GeneratedMediaKind.VIDEO,
        GeneratedMediaKind.AUDIO,
        GeneratedMediaKind.FILE,
        -> GeneratedGatedMediaCardContent(block, modifier)
    }
}

/**
 * The card every generated media kind sits in (web `GeneratedImageCard`): a
 * block at most 92% of the row wide — `max-w-[92%] rounded-2xl border
 * border-[app-border] bg-[app-tool-card-bg] p-3` — with a 12px line in the
 * hint color for its header, `mb-2 truncate font-medium`:
 * "{label}: {fileName}".
 */
@Composable
private fun GeneratedMediaCard(block: GeneratedImageBlock, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val kind = generatedMediaKind(block.mimeType)
    val label = stringResource(kind.labelRes)
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = tokens.toolCardBg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = modifier.fillMaxWidth(0.92f),
    ) {
        // The border takes a pixel of the box, as a CSS border does.
        Box(Modifier.padding(1.dp)) {
            Column(Modifier.padding(12.dp)) {
                Text(
                    text = stringResource(R.string.media_displayed_header, label, block.fileName),
                    style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
                content()
            }
        }
    }
}

/** The label ("Displayed video" …) localized, shared by the error line. */
@Composable
private fun mediaLabel(block: GeneratedImageBlock): String =
    stringResource(generatedMediaKind(block.mimeType).labelRes)

/**
 * Why a generated media load failed, in the five buckets the card words
 * separately (C): a request that timed out, the hub answering 503 or 504, a
 * plain network failure, and everything else.
 */
internal enum class GeneratedMediaFailure { TIMEOUT, UNAVAILABLE, GATEWAY_TIMEOUT, NETWORK, GENERIC }

/** Localized wording for one [GeneratedMediaFailure] bucket. */
internal val GeneratedMediaFailure.messageRes: Int
    get() = when (this) {
        GeneratedMediaFailure.TIMEOUT -> R.string.media_error_timeout
        GeneratedMediaFailure.UNAVAILABLE -> R.string.media_error_unavailable
        GeneratedMediaFailure.GATEWAY_TIMEOUT -> R.string.media_error_gateway_timeout
        GeneratedMediaFailure.NETWORK -> R.string.media_error_network
        GeneratedMediaFailure.GENERIC -> R.string.media_load_failed
    }

/** `HTTP 503` — the wording the shared fetch layer throws (`IOException("HTTP 503")`). */
private val HTTP_STATUS_PATTERN = Regex("""\bHTTP\s+(\d{3})\b""")

/** The HTTP status a failure carries, when it carries one at all. */
internal fun generatedMediaHttpStatus(throwable: Throwable?): Int? {
    if (throwable == null) return null
    (throwable as? HttpException)?.let { return it.response.code }
    val message = throwable.message ?: return null
    return HTTP_STATUS_PATTERN.find(message)?.groupValues?.get(1)?.toIntOrNull()
}

/**
 * The bucket [throwable] belongs to (C). Status codes win over the exception
 * type (a 504 is a gateway timeout even when it arrives as a plain
 * [IOException]), a timeout is a timeout whatever carried it, and any other
 * I/O failure is the reader's network.
 */
internal fun generatedMediaFailure(throwable: Throwable?): GeneratedMediaFailure {
    if (throwable == null) return GeneratedMediaFailure.GENERIC
    when (generatedMediaHttpStatus(throwable)) {
        503 -> return GeneratedMediaFailure.UNAVAILABLE
        504 -> return GeneratedMediaFailure.GATEWAY_TIMEOUT
    }
    val message = throwable.message?.lowercase().orEmpty()
    return when {
        throwable is SocketTimeoutException -> GeneratedMediaFailure.TIMEOUT
        throwable is InterruptedIOException -> GeneratedMediaFailure.TIMEOUT
        message.contains("timeout") || message.contains("timed out") -> GeneratedMediaFailure.TIMEOUT
        // Any other status (404…) keeps the generic wording instead of a code.
        generatedMediaHttpStatus(throwable) != null -> GeneratedMediaFailure.GENERIC
        throwable is IOException -> GeneratedMediaFailure.NETWORK
        else -> GeneratedMediaFailure.GENERIC
    }
}

/**
 * Identity of one load attempt (C): the block plus its retry nonce. A retry
 * asks for a *new* key, so neither Compose's composition nor Coil's caches can
 * answer it with the failed attempt.
 */
internal fun generatedMediaAttemptKey(blockId: String, nonce: Int): String = "$blockId#$nonce"

/** The nonce a retry asks for: never the failed one. */
internal fun nextGeneratedMediaRetryNonce(nonce: Int): Int = nonce + 1

/** Coil request for one attempt; a retry gets a memory-cache key of its own. */
private fun generatedMediaImageRequest(context: android.content.Context, url: String, nonce: Int): ImageRequest =
    ImageRequest.Builder(context)
        .data(url)
        .apply { if (nonce > 0) memoryCacheKey("$url#retry$nonce") }
        .build()

/** Longest edge a small generated picture is drawn at, so an icon is not a speck. */
internal const val GENERATED_MEDIA_MIN_EDGE_DP: Float = 64f

/** Most a tiny picture is magnified on its way to that edge. */
internal const val GENERATED_MEDIA_MAX_UPSCALE: Float = 16f

/** Drawn size of a magnified generated picture, in dp. */
internal data class GeneratedImageDisplaySize(val widthDp: Float, val heightDp: Float)

/**
 * Drawn size for a picture smaller than [GENERATED_MEDIA_MIN_EDGE_DP] on its
 * longest edge (C): the longest edge grows to that floor, capped at
 * [GENERATED_MEDIA_MAX_UPSCALE]× magnification, the aspect ratio untouched.
 * Null means "draw it as it is" — a picture already big enough, or one whose
 * intrinsic size is not known yet.
 */
internal fun generatedImageDisplaySize(
    intrinsicWidth: Int,
    intrinsicHeight: Int,
    density: Float,
): GeneratedImageDisplaySize? {
    if (intrinsicWidth <= 0 || intrinsicHeight <= 0 || density <= 0f) return null
    val longestEdgeDp = maxOf(intrinsicWidth, intrinsicHeight) / density
    if (longestEdgeDp >= GENERATED_MEDIA_MIN_EDGE_DP) return null
    val factor = minOf(GENERATED_MEDIA_MIN_EDGE_DP / longestEdgeDp, GENERATED_MEDIA_MAX_UPSCALE)
    return GeneratedImageDisplaySize(
        widthDp = intrinsicWidth / density * factor,
        heightDp = intrinsicHeight / density * factor,
    )
}

/** Tallest a generated media box may get, in dp, before the viewport has a say. */
internal const val GENERATED_MEDIA_MAX_HEIGHT_DP: Float = 448f

/** Share of the viewport a generated media box may use on a short screen. */
internal const val GENERATED_MEDIA_VIEWPORT_FRACTION: Float = 0.6f

/**
 * Height budget every generated media box shares (C) — image, video and the
 * gated placeholder alike: `min(448dp, 60% of the viewport)`, so a card never
 * takes more than the reader can see at once. An unknown viewport keeps the
 * historical 448dp cap.
 */
internal fun generatedMediaMaxHeightDp(viewportHeightDp: Float): Float {
    if (viewportHeightDp <= 0f) return GENERATED_MEDIA_MAX_HEIGHT_DP
    return minOf(GENERATED_MEDIA_MAX_HEIGHT_DP, viewportHeightDp * GENERATED_MEDIA_VIEWPORT_FRACTION)
}

/** The shared height budget, read off the window the card is drawn in. */
@Composable
private fun generatedMediaMaxHeight(): Dp = with(LocalDensity.current) {
    generatedMediaMaxHeightDp(LocalWindowInfo.current.containerSize.height.toDp().value).dp
}

/**
 * What the loader reports for a failure the card has no bucket for: the web's
 * own wording — "HTTP 404" for a bad status, the I/O message otherwise (C's
 * generic bucket keeps that detail rather than swallowing it).
 */
internal fun generatedMediaDetail(throwable: Throwable?): String? = when (throwable) {
    null -> null
    is HttpException -> "HTTP ${throwable.response.code}"
    is IOException -> throwable.message?.takeIf { it.isNotBlank() }
    else -> null
}

/**
 * Web: `{label} is unavailable. {error}` in `text-sm text-[app-hint]`, with a
 * retry beside it (C) — the row a failed load turns into, whatever its kind.
 * The four buckets the card can word itself (timeout, 503, 504, network) say
 * their piece in the reader's language; anything else keeps the loader's own
 * detail, as the web does.
 */
@Composable
private fun GeneratedMediaErrorRow(
    label: String,
    throwable: Throwable?,
    modifier: Modifier = Modifier,
    onRetry: (() -> Unit)? = null,
) {
    val failure = generatedMediaFailure(throwable)
    val reason = when (failure) {
        GeneratedMediaFailure.GENERIC ->
            generatedMediaDetail(throwable) ?: stringResource(R.string.media_load_failed)

        else -> stringResource(failure.messageRes)
    }
    Column(modifier = modifier.fillMaxWidth()) {
        Text(
            text = stringResource(R.string.media_displayed_unavailable, label, reason),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
        )
        if (onRetry != null) {
            TextButton(
                onClick = onRetry,
                modifier = Modifier.testTag("generated-media-retry"),
            ) {
                Text(stringResource(R.string.media_retry))
            }
        }
    }
}

/**
 * Image intent: unchanged rendering — authed Coil thumbnail, tap opens the
 * full-screen viewer dialog (no skeleton: image loads hit the warm 256 MB
 * disk cache). On Coil failure the card now shows the web's unavailable
 * line instead of a silent empty hole (G8).
 */
@Composable
private fun GeneratedImageCardContent(block: GeneratedImageBlock, modifier: Modifier = Modifier) {
    val media = LocalChatMedia.current
    val context = LocalContext.current
    val density = LocalDensity.current.density
    val url = remember(block.imageId) { media.generatedImageUrl(block.imageId) }
    // C: a retry is a new attempt — its own key, so nothing composed (or
    // cached) for the failed one can answer it.
    var nonce by remember(block.id) { mutableIntStateOf(0) }
    var viewerOpen by remember(block.id) { mutableStateOf(false) }
    var failure by remember(block.id) { mutableStateOf<Throwable?>(null) }
    // C: a picture far smaller than the card is drawn at its natural size by
    // `Fit` — a few pixels of nothing. This is the size it is magnified to.
    var tiny by remember(block.id) { mutableStateOf<GeneratedImageDisplaySize?>(null) }
    // Web `GeneratedImageCard` keeps the `fileSize` of the blob it fetched
    // (`ToolMessage.tsx:218`) and hands it to `ImagePreview`. Native renders the
    // hub URL through Coil and never holds the blob, so the size is asked for
    // once, when the viewer opens — the same fetch the web does, on the same
    // cached client — and stays null (no line) until it lands.
    var mediaSize by remember(block.id) { mutableStateOf<Long?>(null) }
    val label = mediaLabel(block)
    val loader = media.imageLoader
    val maxHeight = generatedMediaMaxHeight()

    LaunchedEffect(block.id, viewerOpen, url) {
        val fetch = media.fetchGeneratedMedia ?: return@LaunchedEffect
        val target = url ?: return@LaunchedEffect
        if (!viewerOpen || mediaSize != null) return@LaunchedEffect
        mediaSize = runCatching { fetch(target, block.imageId, block.fileName).length() }.getOrNull()
    }

    if (loader == null || url == null) {
        GeneratedMediaCard(block, modifier) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(vertical = 4.dp),
            ) {
                Icon(
                    imageVector = HapiImageGlyph,
                    contentDescription = null,
                    modifier = Modifier.padding(end = 4.dp).size(16.dp),
                    tint = MaterialTheme.hapi.hint,
                )
                Text(
                    text = block.fileName,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.hapi.hint,
                )
            }
        }
        return
    }

    GeneratedMediaCard(block, modifier) {
        val currentFailure = failure
        if (currentFailure != null) {
            // C: the failed row carries a retry; the retry rebuilds the key and
            // starts the load over instead of leaving a dead card behind.
            GeneratedMediaErrorRow(label, currentFailure) {
                nonce = nextGeneratedMediaRetryNonce(nonce)
                failure = null
                tiny = null
            }
            return@GeneratedMediaCard
        }
        // `flex min-h-32 min-w-[12rem] items-center justify-center rounded-xl
        // bg-[app-subtle-bg]` around the picture, `max-h-[min(28rem,60vh)]
        // max-w-full rounded-xl` itself — the shared budget (C).
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 128.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(MaterialTheme.hapiTokens.subtleBg),
            contentAlignment = Alignment.Center,
        ) {
            // Keyed by the attempt: a retry composes a fresh painter instead of
            // reusing the failed one (C).
            key(generatedMediaAttemptKey(block.id, nonce)) {
                AsyncImage(
                    model = generatedMediaImageRequest(context, url, nonce),
                    imageLoader = loader,
                    contentDescription = block.fileName,
                    contentScale = ContentScale.Fit,
                    onState = { state ->
                        when (state) {
                            is AsyncImagePainter.State.Error -> {
                                failure = state.result.throwable
                                tiny = null
                            }

                            is AsyncImagePainter.State.Success -> {
                                failure = null
                                tiny = generatedImageDisplaySize(
                                    intrinsicWidth = state.result.drawable.intrinsicWidth,
                                    intrinsicHeight = state.result.drawable.intrinsicHeight,
                                    density = density,
                                )
                            }

                            else -> Unit
                        }
                    },
                    modifier = (
                        tiny?.let { Modifier.width(it.widthDp.dp).height(it.heightDp.dp) }
                            ?: Modifier.fillMaxWidth().heightIn(max = maxHeight)
                        )
                        .clip(RoundedCornerShape(12.dp))
                        .clickable { viewerOpen = true },
                )
            }
        }
    }

    if (viewerOpen) {
        ZoomableImageViewerDialog(
            images = listOf(
                ZoomableImage(
                    content = ZoomableImageContent.Loaded(url, loader),
                    fileName = block.fileName,
                    sizeBytes = mediaSize,
                ),
            ),
            onDismiss = { viewerOpen = false },
        )
    }
}

/**
 * Video / audio / file intents — the web's gated card (G4): a Load /
 * Prepare-download button until the user asks, a pulsing skeleton while
 * fetching (G7), then the type's renderer, or the unavailable error line
 * (G8, no separate "unsupported" class: unknown mimes are FILE cards).
 */
@Composable
private fun GeneratedGatedMediaCardContent(block: GeneratedImageBlock, modifier: Modifier = Modifier) {
    val kind = generatedMediaKind(block.mimeType)
    val media = LocalChatMedia.current
    val url = remember(block.imageId) { media.generatedImageUrl(block.imageId) }
    var loadRequested by remember(block.id) { mutableStateOf(false) }
    var file by remember(block.id) { mutableStateOf<File?>(null) }
    var error by remember(block.id) { mutableStateOf<Throwable?>(null) }
    // C: a retry is a new attempt — a new nonce re-runs the fetch instead of
    // re-reading the failed state.
    var nonce by remember(block.id) { mutableIntStateOf(0) }
    val label = mediaLabel(block)
    val maxHeight = generatedMediaMaxHeight()

    LaunchedEffect(block.imageId, loadRequested, nonce) {
        if (!loadRequested || file != null) return@LaunchedEffect
        val fetcher = media.fetchGeneratedMedia
        if (fetcher == null || url == null) {
            error = GeneratedMediaUnavailableException()
            return@LaunchedEffect
        }
        try {
            file = fetcher(url, block.imageId, block.fileName)
            error = null
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (t: Throwable) {
            error = t
        }
    }

    GeneratedMediaCard(block, modifier) {
        val current = file
        val failure = error
        when {
            current != null -> when (kind) {
                GeneratedMediaKind.VIDEO -> GeneratedVideoPlayer(current, block, label, maxHeight)
                GeneratedMediaKind.AUDIO -> GeneratedAudioPlayer(current, label)
                GeneratedMediaKind.FILE -> GeneratedFileActions(current, block)
                GeneratedMediaKind.IMAGE -> Unit // unreachable: images never gate
            }
            failure != null -> GeneratedMediaErrorRow(label, failure) {
                // C: rebuild the attempt key and ask again.
                nonce = nextGeneratedMediaRetryNonce(nonce)
                file = null
                error = null
            }
            !loadRequested -> GeneratedMediaGateButton(kind, maxHeight) { loadRequested = true }
            else -> GeneratedMediaSkeleton(maxHeight)
        }
    }
}

/**
 * Web G4 gate: h-48 w-72 subtle box whose label is the Load / Prepare button —
 * the 192 dp placeholder yields to the shared height budget on a short screen
 * (C), so the gate never pushes its own card off the page.
 */
@Composable
private fun GeneratedMediaGateButton(kind: GeneratedMediaKind, maxHeight: Dp, onLoad: () -> Unit) {
    Surface(
        onClick = onLoad,
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.hapiTokens.subtleBg,
        border = BorderStroke(1.dp, MaterialTheme.hapiTokens.border),
        modifier = Modifier
            .widthIn(max = 288.dp)
            .fillMaxWidth()
            .height(minOf(192.dp, maxHeight)),
    ) {
        Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxSize()) {
            Text(
                text = stringResource(kind.loadActionRes ?: R.string.media_prepare_download),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

/** Web G7 loading skeleton: gray pulsing h-48 w-72 block, same budget as the gate (C). */
@Composable
private fun GeneratedMediaSkeleton(maxHeight: Dp) {
    // P6f: 1 to 0.4 and back, and a plain block when the device asks for reduced motion.
    val alpha = rememberPulseAlpha(label = "generated-media-pulse", from = 1f, to = 0.4f, periodMillis = 700)
    Box(
        modifier = Modifier
            .widthIn(max = 288.dp)
            .fillMaxWidth()
            .height(minOf(192.dp, maxHeight))
            .clip(RoundedCornerShape(12.dp))
            .alpha(alpha)
            .background(MaterialTheme.hapiTokens.subtleBg),
    )
}

/**
 * Video player — web G11 (`<video controls playsInline>`): framework
 * [VideoView] + [MediaController] in an [AndroidView], zero new media
 * dependencies (no Media3 on the classpath; adding it just for this card
 * is not worth the ~MB). Plays the downloaded cache file (no streaming:
 * the hub URL needs the JWT header the platform player cannot send).
 * Codec failures surface the web's unavailable line with a playback reason.
 */
@Composable
private fun GeneratedVideoPlayer(file: File, block: GeneratedImageBlock, label: String, maxHeight: Dp) {
    var playbackFailed by remember(block.id) { mutableStateOf(false) }
    val videoView = remember { mutableStateOf<VideoView?>(null) }
    DisposableEffect(file) {
        onDispose { videoView.value?.stopPlayback() }
    }
    if (playbackFailed) {
        // A codec failure is not a fetch failure: it keeps the playback wording
        // and gets no retry button (re-preparing would fail the same way).
        Text(
            text = stringResource(
                R.string.media_displayed_unavailable,
                label,
                stringResource(R.string.media_playback_failed),
            ),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
        )
        return
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 128.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.hapiTokens.subtleBg),
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { context ->
                VideoView(context).apply {
                    setBackgroundColor(android.graphics.Color.BLACK)
                    setVideoURI(Uri.fromFile(file))
                    val controller = MediaController(context)
                    controller.setMediaPlayer(this)
                    setMediaController(controller)
                    setOnErrorListener { _, _, _ ->
                        playbackFailed = true
                        true
                    }
                    videoView.value = this
                }
            },
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = maxHeight)
                .clip(RoundedCornerShape(12.dp)),
        )
    }
}

/**
 * Audio player — web G12 (`<audio controls preload="metadata">`) degraded to
 * a compact row: play/pause + scrub + m:ss readout. Decisions live in the
 * JVM-tested [GeneratedAudioSession] over the [MediaPlayer] adapter; the
 * browser element's volume/speed chrome has no framework-free equivalent
 * here (device volume keys cover volume); no waveform — the web card has
 * none either. Disposing the card releases the player.
 */
@Composable
private fun GeneratedAudioPlayer(file: File, label: String) {
    val session = remember(file) { GeneratedAudioSession(MediaPlayerAudioPlayer()) }
    val prepared by session.prepared.collectAsState()
    val playing by session.playing.collectAsState()
    val durationMs by session.durationMs.collectAsState()
    val positionMs by session.positionMs.collectAsState()
    val playbackFailed by session.failed.collectAsState()
    var dragging by remember(file) { mutableStateOf(false) }
    var dragFraction by remember(file) { mutableFloatStateOf(0f) }

    if (playbackFailed) {
        Text(
            text = stringResource(
                R.string.media_displayed_unavailable,
                label,
                stringResource(R.string.media_playback_failed),
            ),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
        )
        return
    }

    DisposableEffect(session) {
        onDispose { session.release() }
    }
    LaunchedEffect(session) {
        session.prepare(file.absolutePath)
    }
    LaunchedEffect(playing) {
        while (playing) {
            session.pollPosition()
            delay(250)
        }
    }

    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        IconButton(enabled = prepared, onClick = { session.togglePlayPause() }) {
            if (playing) {
                Icon(painterResource(R.drawable.ic_pause), stringResource(R.string.media_pause))
            } else {
                Icon(Icons.Filled.PlayArrow, stringResource(R.string.media_play))
            }
        }
        val fraction = if (dragging) {
            dragFraction
        } else if (durationMs > 0) {
            positionMs.coerceIn(0, durationMs).toFloat() / durationMs
        } else {
            0f
        }
        Slider(
            enabled = prepared,
            value = fraction.coerceIn(0f, 1f),
            onValueChange = {
                dragging = true
                dragFraction = it
            },
            onValueChangeFinished = {
                session.seekToFraction(dragFraction)
                dragging = false
            },
            modifier = Modifier.weight(1f),
        )
        Text(
            text = "${formatPlaybackTime(positionMs)} / ${formatPlaybackTime(durationMs)}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.hapi.hint,
        )
    }
}

/** App side of the [GeneratedAudioPlayer] seam: framework [MediaPlayer]. */
private class MediaPlayerAudioPlayer : GeneratedAudioPlayer {
    private val player = MediaPlayer()

    override fun setDataSource(path: String) = player.setDataSource(path)

    override fun prepareAsync() = player.prepareAsync()

    override fun setOnPreparedListener(onPrepared: (Int) -> Unit) {
        player.setOnPreparedListener { p -> onPrepared(p.duration) }
    }

    override fun setOnCompletionListener(onCompletion: () -> Unit) {
        player.setOnCompletionListener { onCompletion() }
    }

    override fun setOnErrorListener(onError: () -> Boolean) {
        player.setOnErrorListener { _, _, _ -> onError() }
    }

    override fun start() = player.start()

    override fun pause() = player.pause()

    override fun seekTo(positionMs: Int) = player.seekTo(positionMs)

    override fun currentPositionMs(): Int = player.currentPosition

    override fun release() = player.release()
}

/**
 * File intent — web G13's bordered icon + filename row; the browser's single
 * download link becomes the two Android outlets the platform offers: Open
 * (ACTION_VIEW over the FileProvider cache uri) and Save (system
 * ACTION_CREATE_DOCUMENT picker, no storage permission needed).
 */
@Composable
private fun GeneratedFileActions(file: File, block: GeneratedImageBlock) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var openFailed by remember(block.id) { mutableStateOf(false) }
    var saveFailed by remember(block.id) { mutableStateOf(false) }
    val mimeType = block.mimeType ?: "application/octet-stream"
    val saveLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.CreateDocument(mimeType),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            val saved = withContext(Dispatchers.IO) {
                runCatching {
                    context.contentResolver.openOutputStream(uri)?.use { out ->
                        file.inputStream().use { it.copyTo(out) }
                    } ?: error("stream closed")
                }.isSuccess
            }
            saveFailed = !saved
        }
    }

    if (openFailed) {
        Text(
            text = stringResource(R.string.media_open_failed),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.padding(bottom = 4.dp),
        )
    }
    if (saveFailed) {
        Text(
            text = stringResource(R.string.media_save_failed),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.padding(bottom = 4.dp),
        )
    }
    // `flex items-center gap-3 rounded-xl border border-[app-border]
    // bg-[app-subtle-bg] px-4 py-3 text-sm font-medium` — the web's row is a
    // download link reading "Download {fileName}"; here its two outlets, Open
    // and Save, stay as the two trailing buttons.
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .border(
                BorderStroke(1.dp, MaterialTheme.hapiTokens.border),
                RoundedCornerShape(12.dp),
            )
            .background(MaterialTheme.hapiTokens.subtleBg)
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Icon(
            painterResource(R.drawable.ic_file),
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(24.dp),
        )
        Text(
            text = block.fileName,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TextButton(onClick = {
            openFailed = false
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.attachments", file)
            val open = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try {
                context.startActivity(open)
            } catch (_: ActivityNotFoundException) {
                openFailed = true
            }
        }) { Text(stringResource(R.string.media_open)) }
        TextButton(onClick = {
            saveFailed = false
            saveLauncher.launch(block.fileName)
        }) { Text(stringResource(R.string.media_save)) }
    }
}

@androidx.compose.ui.tooling.preview.Preview(showBackground = true)
@Composable
private fun GeneratedMediaBlocksPreview() {
    // Gate states only — the loaded players (VideoView/MediaPlayer) are not
    // instantiated in previews; with the default ChatMedia (null fetcher)
    // a tapped gate would surface the unavailable line.
    app.hapi.companion.ui.theme.HapiTheme {
        androidx.compose.material3.Surface {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                GeneratedImageBlockView(
                    GeneratedImageBlock(
                        id = "g1", localId = null, createdAt = 0, invokedAt = null,
                        imageId = "img-1", fileName = "screenshot.png",
                        mimeType = null, source = null, meta = null,
                    ),
                )
                GeneratedImageBlockView(
                    GeneratedImageBlock(
                        id = "g2", localId = null, createdAt = 0, invokedAt = null,
                        imageId = "img-2", fileName = "clip.mp4",
                        mimeType = "video/mp4", source = null, meta = null,
                    ),
                )
                GeneratedImageBlockView(
                    GeneratedImageBlock(
                        id = "g3", localId = null, createdAt = 0, invokedAt = null,
                        imageId = "img-3", fileName = "voice-memo.m4a",
                        mimeType = "audio/mp4", source = null, meta = null,
                    ),
                )
                GeneratedImageBlockView(
                    GeneratedImageBlock(
                        id = "g4", localId = null, createdAt = 0, invokedAt = null,
                        imageId = "img-4", fileName = "report.pdf",
                        mimeType = "application/pdf", source = null, meta = null,
                    ),
                )
            }
        }
    }
}
