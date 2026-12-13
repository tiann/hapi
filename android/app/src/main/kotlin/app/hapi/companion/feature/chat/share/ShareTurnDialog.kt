package app.hapi.companion.feature.chat.share

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.feature.files.CreateDocumentNamed
import app.hapi.companion.feature.files.FileDownloads
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.protocol.chat.VisibleChatBlock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import app.hapi.companion.feature.chat.MessageActionButton
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.theme.hapi


/**
 * Compact share affordance shown under message cards that can anchor a
 * question-and-answer turn.
 */
@Composable
internal fun ShareTurnEntry(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    MessageActionButton(onClick = onClick, tag = "chat-share-turn", description = stringResource(R.string.chat_share_turn), modifier = modifier) {
        // web `ShareIcon` of ShareTurnButton, 14px.
        Icon(
            HapiIcons.ShareTurn,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = MaterialTheme.hapi.hint,
        )
    }
}

/** Prepared card image plus the text fallback and the drawn layout for the same turn. */
private data class PreparedCard(
    val imageFile: File,
    val image: Bitmap,
    val plainText: String,
    val layout: ShareCard,
    val pictures: Map<String, Bitmap>,
)

/**
 * What the card can do besides the system share panel — the web
 * `ShareTurnDialog.tsx`'s two other buttons: `copyImageBlob` puts the picture
 * on the clipboard, `downloadBlob` saves it as a file.
 *
 * On Android the clipboard carries a uri rather than bytes (the web's
 * `ClipboardItem` has no equivalent), so "copy image" hands the attachment
 * [`FileProvider`] uri over as an image clip, and "save" goes through the
 * Storage Access Framework, writing with the shared [`FileDownloads.writeTo`]
 * the files feature already uses. Both report failure instead of throwing:
 * the dialog keeps its one failure line for either.
 */
internal object ShareTurnCardActions {

    /** The attachment provider the share card's PNG is served from. */
    fun providerAuthority(context: Context): String = context.packageName + ".attachments"

    /**
     * Web `copyImageBlob`: the card as an image clip ([ClipData.newUri], the
     * platform's way of copying a picture). False when the clipboard is not
     * there or refuses the clip.
     */
    fun copyImage(context: Context, uri: Uri, label: String): Boolean {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        return try {
            clipboard.setPrimaryClip(ClipData.newUri(context.contentResolver, label, uri))
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * The preview's code copy (E): the block's own source, as text. The web's
     * code header copies the same thing (`data-hapi-code-copy`).
     */
    fun copyText(context: Context, text: String, label: String): Boolean {
        if (text.isEmpty()) return false
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        return try {
            clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Web `downloadBlob`: the prepared PNG's bytes written to the uri the
     * create-document picker returned.
     */
    suspend fun savePng(context: Context, uri: Uri, bytes: ByteArray): Boolean =
        FileDownloads.writeTo(context, uri, bytes)

    /** The bytes the dialog hands the picker: the PNG it rendered. */
    suspend fun cardBytes(card: File): ByteArray? = withContext(Dispatchers.IO) {
        runCatching { card.readBytes() }.getOrNull()
    }
}

/** One opened picture: the gallery and the entry the tap chose. */
private data class ShareZoom(val images: List<ZoomableImage>, val initialIndex: Int)

/**
 * Share-one-turn dialog: renders the anchored question-and-answer turn to a
 * card image, previews it, and hands it to the system share panel. When the
 * image cannot be produced or no target accepts images, the turn's plain
 * text goes out instead.
 *
 * The card itself carries the message's rendering, not its source: markdown
 * emphasis becomes styled runs, fences and CLI output become code blocks in the
 * thread's own colours (A), tables become grids, pictures are drawn from their
 * bytes (D), and a `mermaid` fence is drawn as the diagram itself (B),
 * falling back to its source. The preview answers taps and code (E): a tap on a
 * picture opens it full screen, and a code-carrying card gets copy-code and
 * wrap/no-wrap actions.
 */
@Composable
internal fun ShareTurnDialog(
    target: VisibleChatBlock,
    blocks: List<VisibleChatBlock>,
    info: ShareTurnSessionInfo?,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val media = LocalChatMedia.current
    val interactions = LocalChatInteractions.current
    val selection = remember(target, blocks) { ShareTurnSelection.selectTurnBlocks(blocks, target) }
    val segments = remember(selection) { ShareTurnSelection.shareableSegments(selection) }
    val plainText = remember(segments) { ShareTurnSelection.plainText(segments) }
    val title = info?.title.orEmpty().ifEmpty { ShareTurnFileNames.FALLBACK_TITLE }
    val caption = remember(info) {
        info?.let { buildCaption(context, it) }.orEmpty()
    }
    val metrics = remember { ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()) }
    val mediaRefs = remember(segments) { segments.mapNotNull { it.media } }

    var prepared by remember(target, blocks, info) { mutableStateOf<PreparedCard?>(null) }
    var preparing by remember(target, blocks, info) { mutableStateOf(segments.isNotEmpty()) }
    var failure by remember(target, blocks, info) { mutableStateOf(false) }
    // Web `copied` / `busy === 'download'`: what the extra buttons say
    // while they work.
    var copied by remember(target, blocks, info) { mutableStateOf(false) }
    var saving by remember(target, blocks, info) { mutableStateOf(false) }
    // E: the preview's own two switches — the code copy's "done" flash and
    // the wrap toggle that re-lays the card.
    var codeCopied by remember(target, blocks, info) { mutableStateOf(false) }
    var codeWrap by remember(target, blocks, info) { mutableStateOf(true) }
    var zoom by remember(target, blocks, info) { mutableStateOf<ShareZoom?>(null) }
    val scope = rememberCoroutineScope()

    // A: every formula of the turn, keyed by the content layer, rendered
    // off-screen before layout exactly like the pictures.
    val mathRequests = remember(segments) { ShareCardMath.requestsOf(segments) }
    // B/P6t: every `mermaid` fence of the turn, rendered through the same
    // pipeline into the same bitmap map.
    val mermaidRequests = remember(segments) { ShareCardMermaid.requestsOf(segments) }
    // D: picture bytes and formula bitmaps are resolved before layout — the
    // layout needs their sizes, and a key that cannot be resolved never
    // reaches it (the card falls back to the file name / the LaTeX source).
    var pictures by remember(target, blocks, info) { mutableStateOf<Map<String, Bitmap>>(emptyMap()) }
    // Layout waits for both: a card drawn before they arrive would print file
    // names and LaTeX and then flash the real thing.
    var picturesReady by remember(target, blocks, info) {
        mutableStateOf(mediaRefs.isEmpty() && mathRequests.isEmpty() && mermaidRequests.isEmpty())
    }
    LaunchedEffect(mediaRefs, mathRequests, mermaidRequests, media, interactions, context, metrics) {
        if (mediaRefs.isEmpty() && mathRequests.isEmpty() && mermaidRequests.isEmpty()) {
            pictures = emptyMap()
            picturesReady = true
            return@LaunchedEffect
        }
        picturesReady = false
        val box = ShareCardImages.boxFor(metrics)
        // One pipeline, three sources: pictures decode, formulas render and
        // diagrams draw side by side, and all land in the same key → bitmap map
        // the layout reads.
        val resolved = coroutineScope {
            val imageJob = async {
                ShareCardImages.resolve(
                    refs = mediaRefs,
                    maxWidth = box.first,
                    maxHeight = box.second,
                    fetchGenerated = media.fetchGeneratedMedia,
                    generatedUrl = media.generatedImageUrl,
                    fetchAttachmentPreview = interactions?.attachmentPreviewBytes,
                )
            }
            val mathJob = async {
                // A card-wide budget: a dozen formulas must not hold the preview
                // hostage — the ones past it fall back to their source.
                val deadline = System.currentTimeMillis() + ShareCardMath.BATCH_BUDGET_MS
                ShareCardMath.resolve(mathRequests) { request ->
                    if (System.currentTimeMillis() > deadline) return@resolve null
                    ShareCardMathCapture.capture(
                        context = context,
                        request = request,
                        widthPx = metrics.contentWidth.toInt().coerceAtLeast(1),
                        heightCapPx = metrics.imageMaxHeight.toInt().coerceAtLeast(1),
                        textColorArgb = ShareCardBitmap.AGENT_INK,
                        fontSizePx = ShareCardBitmap.BODY_SIZE.toInt(),
                    )
                }
            }
            val mermaidJob = async {
                // Its own budget: a diagram lays out mermaid's whole grammar, so
                // it may take longer than a formula — but never the whole card.
                val deadline = System.currentTimeMillis() + ShareCardMermaid.BATCH_BUDGET_MS
                ShareCardMermaid.resolve(mermaidRequests) { request ->
                    if (System.currentTimeMillis() > deadline) return@resolve null
                    ShareCardMermaidCapture.capture(
                        context = context,
                        request = request,
                        widthPx = metrics.contentWidth.toInt().coerceAtLeast(1),
                        heightCapPx = metrics.imageMaxHeight.toInt().coerceAtLeast(1),
                        dark = false,
                    )
                }
            }
            imageJob.await() + mathJob.await() + mermaidJob.await()
        }
        pictures = resolved
        picturesReady = true
    }

    LaunchedEffect(target, blocks, info, segments, pictures, picturesReady, codeWrap) {
        if (segments.isEmpty()) return@LaunchedEffect
        if (!picturesReady) {
            preparing = true
            return@LaunchedEffect
        }
        preparing = prepared == null
        val outcome = withContext(Dispatchers.IO) {
            runCatching {
                val measurer = ShareCardBitmap.createMeasurer()
                val layout = ShareCardLayout.layoutShareCard(
                    title = title,
                    metadataLabels = caption,
                    segments = segments,
                    measurer = measurer,
                    metrics = metrics,
                    footerText = context.getString(R.string.chat_share_turn_footer),
                    imageSizes = ShareCardImages.sizesOf(pictures),
                    codeWrap = codeWrap,
                )
                val bitmap = ShareCardBitmap.renderBitmap(layout, pictures)
                val fileName = ShareTurnFileNames.shareImageFileName(title, System.currentTimeMillis())
                val file = ShareCardBitmap.writePng(context, bitmap, fileName)
                PreparedCard(file, bitmap, plainText, layout, pictures)
            }
        }
        prepared = outcome.getOrNull()
        preparing = false
        failure = outcome.isFailure
    }

    fun shareText() {
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, plainText)
            putExtra(Intent.EXTRA_TITLE, title)
        }
        try {
            context.startActivity(Intent.createChooser(send, context.getString(R.string.chat_share_turn)))
        } catch (_: ActivityNotFoundException) {
            failure = true
        }
    }

    fun shareImage(card: PreparedCard) {
        try {
            val uri = FileProvider.getUriForFile(context, ShareTurnCardActions.providerAuthority(context), card.imageFile)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_TITLE, title)
                clipData = ClipData.newRawUri("HAPI", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(Intent.createChooser(send, context.getString(R.string.chat_share_turn)))
        } catch (_: ActivityNotFoundException) {
            shareText()
        } catch (_: Exception) {
            shareText()
        }
    }

    /** Web `withPng(copyImageBlob, 'copy')`: the card on the clipboard. */
    fun copyImage(card: PreparedCard) {
        val uri = runCatching {
            FileProvider.getUriForFile(context, ShareTurnCardActions.providerAuthority(context), card.imageFile)
        }.getOrNull()
        copied = uri != null && ShareTurnCardActions.copyImage(context, uri, title)
        if (!copied) failure = true
    }

    // Web `withPng(downloadBlob, 'download')`: the Storage Access Framework
    // picks the file, `FileDownloads.writeTo` writes it. A dismissed picker
    // is not a failure — nothing was asked to be saved.
    val savePngLauncher = rememberLauncherForActivityResult(CreateDocumentNamed()) { uri ->
        val card = prepared
        if (uri == null || card == null) {
            saving = false
            return@rememberLauncherForActivityResult
        }
        scope.launch {
            val bytes = ShareTurnCardActions.cardBytes(card.imageFile)
            val written = bytes != null && ShareTurnCardActions.savePng(context, uri, bytes)
            saving = false
            if (!written) failure = true
        }
    }

    fun savePng(card: PreparedCard) {
        saving = true
        savePngLauncher.launch(
            "image/png" to ShareTurnFileNames.shareImageFileName(title, System.currentTimeMillis()),
        )
    }

    // "Copied" is a moment, not a state: the button goes back to its label, as
    // the web's `copied` flag does.
    LaunchedEffect(copied) {
        if (copied) {
            delay(2000)
            copied = false
        }
    }
    LaunchedEffect(codeCopied) {
        if (codeCopied) {
            delay(2000)
            codeCopied = false
        }
    }

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_share_turn)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    segments.isEmpty() -> Text(
                        stringResource(R.string.chat_share_turn_empty),
                        style = MaterialTheme.typography.bodyMedium,
                    )

                    preparing -> Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(Modifier.height(16.dp), strokeWidth = 2.dp)
                        Text(
                            stringResource(R.string.chat_share_turn_preparing),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }

                    else -> {
                        prepared?.let { card ->
                            ShareCardPreview(
                                card = card,
                                onTap = { cardX, cardY -> zoom = zoomTarget(card, cardX, cardY) },
                            )
                        }
                        if (failure) {
                            Text(
                                stringResource(R.string.chat_share_turn_error),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                        // Web `ShareTurnDialog.tsx`'s other two buttons: the card
                        // copied to the clipboard, and the card saved as a PNG.
                        // They follow the preview, quiet beside the share action.
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            HapiButton(
                                label = stringResource(
                                    if (copied) R.string.chat_share_turn_copied else R.string.chat_share_turn_copy,
                                ),
                                onClick = { prepared?.let { card -> copyImage(card) } },
                                enabled = prepared != null && !saving,
                                variant = HapiButtonVariant.Secondary,
                                size = HapiButtonSize.Small,
                                modifier = Modifier.testTag("share-turn-copy"),
                            )
                            HapiButton(
                                label = stringResource(
                                    if (saving) R.string.chat_share_turn_saving else R.string.chat_share_turn_save,
                                ),
                                onClick = { prepared?.let { card -> savePng(card) } },
                                enabled = prepared != null && !saving,
                                variant = HapiButtonVariant.Secondary,
                                size = HapiButtonSize.Small,
                                modifier = Modifier.testTag("share-turn-save"),
                            )
                        }
                        // E: a card with code gets its own two actions — copy the
                        // code, and switch the block between wrapped and clipped.
                        if (prepared?.layout?.hasCode == true) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                HapiButton(
                                    label = stringResource(
                                        if (codeCopied) R.string.chat_share_turn_copied else R.string.chat_share_turn_copy_code,
                                    ),
                                    onClick = {
                                        prepared?.let { card ->
                                            codeCopied = ShareTurnCardActions.copyText(context, card.layout.codeText, title)
                                            if (!codeCopied) failure = true
                                        }
                                    },
                                    enabled = prepared != null,
                                    variant = HapiButtonVariant.Secondary,
                                    size = HapiButtonSize.Small,
                                    modifier = Modifier.testTag("share-turn-copy-code"),
                                )
                                HapiButton(
                                    label = stringResource(
                                        if (codeWrap) R.string.chat_share_turn_wrap_off else R.string.chat_share_turn_wrap_on,
                                    ),
                                    onClick = { codeWrap = !codeWrap },
                                    enabled = prepared != null,
                                    variant = HapiButtonVariant.Secondary,
                                    size = HapiButtonSize.Small,
                                    modifier = Modifier.testTag("share-turn-wrap"),
                                )
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                stringResource(
                    if (preparing) R.string.chat_share_turn_preparing
                    else R.string.chat_share_turn_share,
                ),
                onClick = {
                    val card = prepared
                    when {
                        card != null -> shareImage(card)
                        segments.isNotEmpty() -> shareText()
                        else -> onDismiss()
                    }
                },
                enabled = segments.isNotEmpty() && !preparing,
            )
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.chat_message_details_close), onClick = onDismiss)
        },
    )

    zoom?.let { opened ->
        ZoomableImageViewerDialog(
            images = opened.images,
            initialIndex = opened.initialIndex,
            onDismiss = { zoom = null },
        )
    }
}

/**
 * The card picture in the dialog (B): drawn **1:1 by screen width** — the card
 * keeps its own ratio at exactly the width the dialog offers — inside a window
 * capped at [ShareCardPreviewGeometry.windowHeightDp]. A card taller than the
 * window scrolls (both directions, the window being the only fixed box)
 * instead of being squeezed by a `Fit` into a thin strip.
 *
 * A tap is mapped back through the same scale and the current scroll offsets,
 * so tapping a picture still opens it full screen (E).
 */
@Composable
private fun ShareCardPreview(
    card: PreparedCard,
    onTap: (cardX: Float, cardY: Float) -> Unit,
) {
    val density = LocalDensity.current
    val viewportHeightDp = with(density) { LocalWindowInfo.current.containerSize.height.toDp().value }
    val windowCap = ShareCardPreviewGeometry.windowHeightDp(viewportHeightDp).dp
    val vertical = rememberScrollState()
    val horizontal = rememberScrollState()
    BoxWithConstraints(modifier = Modifier.fillMaxWidth().testTag("share-turn-preview")) {
        // An unbounded parent would make the card infinitely wide; it is shown
        // at nothing rather than measured into a crash.
        val boxWidthPx = if (constraints.hasBoundedWidth) constraints.maxWidth.toFloat() else 0f
        val scale = ShareCardPreviewGeometry.scale(boxWidthPx, card.image.width.toFloat())
        val contentWidth = with(density) { (card.image.width * scale).toDp() }
        val contentHeight = with(density) {
            ShareCardPreviewGeometry.contentHeight(scale, card.image.height.toFloat()).toDp()
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(minOf(windowCap, contentHeight))
                .clipToBounds()
                .verticalScroll(vertical)
                .horizontalScroll(horizontal)
                .pointerInput(card, scale) {
                    detectTapGestures { offset ->
                        onTap(
                            ShareCardPreviewGeometry.cardX(offset.x, horizontal.value, scale),
                            ShareCardPreviewGeometry.cardY(offset.y, vertical.value, scale),
                        )
                    }
                },
        ) {
            Image(
                bitmap = card.image.asImageBitmap(),
                contentDescription = stringResource(R.string.chat_share_turn_preview),
                // The card is already the right shape: stretch it to the box it
                // was measured into, never re-fit it.
                contentScale = ContentScale.FillBounds,
                modifier = Modifier.width(contentWidth).height(contentHeight),
            )
        }
    }
}

/**
 * What a preview tap opens: the picture under the finger when the card has one
 * there, else the card itself. Every drawn picture joins the gallery, so a tap
 * can swipe on to its neighbours — formulas stay out of it (A): they are the
 * card's text, not a photo to open.
 */
private fun zoomTarget(card: PreparedCard, cardX: Float, cardY: Float): ShareZoom {
    val hit = card.layout.imageAt(cardX, cardY)?.takeUnless { it.math || it.diagram }
    val gallery = card.layout.pictures.mapNotNull { image ->
        card.pictures[image.key]?.let { bitmap -> image.key to bitmap }
    }
    if (hit != null && gallery.any { it.first == hit.key }) {
        val index = gallery.indexOfFirst { it.first == hit.key }
        return ShareZoom(
            images = gallery.map { (key, bitmap) ->
                ZoomableImage(ZoomableImageContent.Decoded(bitmap.asImageBitmap()), key.substringAfterLast(':'))
            },
            initialIndex = index,
        )
    }
    return ShareZoom(
        images = listOf(
            ZoomableImage(ZoomableImageContent.Decoded(card.image.asImageBitmap()), card.imageFile.name),
        ),
        initialIndex = 0,
    )
}

/** Caption entries under the card title, with localized time wording. */
private fun buildCaption(context: Context, info: ShareTurnSessionInfo): List<String> {
    val now = System.currentTimeMillis()
    return ShareTurnMetadata.buildLabels(
        info = info,
        formatRelativeTime = { thenMs ->
            when (val bucket = ShareTurnMetadata.classifyRelativeTime(now, thenMs)) {
                ShareRelativeTime.JustNow -> context.getString(R.string.chat_share_turn_just_now)
                is ShareRelativeTime.MinutesAgo ->
                    context.getString(R.string.chat_share_turn_minutes_ago, bucket.minutes)

                is ShareRelativeTime.HoursAgo ->
                    context.getString(R.string.chat_share_turn_hours_ago, bucket.hours)

                is ShareRelativeTime.DaysAgo ->
                    context.getString(R.string.chat_share_turn_days_ago, bucket.days)
                is ShareRelativeTime.AbsoluteDate -> ShareTurnMetadata.formatAbsoluteDate(bucket)
                null -> ""
            }
        },
        formatTimestamp = { thenMs ->
            ShareTurnMetadata.formatTimestamp(thenMs, java.time.ZoneId.systemDefault(), java.util.Locale.getDefault())
        },
    )
}
