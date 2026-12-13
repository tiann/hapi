package app.hapi.companion.feature.files

import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import app.hapi.companion.di.AnimatedImages
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.feature.chat.rememberChatLinkHandler
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.protocol.markdown.MarkdownFileAssets
import coil.ImageLoader
import coil.decode.DataSource
import coil.decode.ImageSource
import coil.decode.SvgDecoder
import coil.fetch.FetchResult
import coil.fetch.Fetcher
import coil.fetch.SourceResult
import coil.request.CachePolicy
import coil.request.Options
import java.util.Base64
import okio.Buffer

private const val WORKSPACE_IMAGE_SCHEME = "hapi-file-preview"
private const val WORKSPACE_IMAGE_HOST = "workspace"

@Composable
internal fun FileMarkdownPreview(
    text: String,
    viewModel: FileViewerViewModel,
    onOpenFile: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current.applicationContext
    val latestOpenFile by rememberUpdatedState(onOpenFile)
    val openLocalPath: (String, Int?) -> Unit = remember(viewModel) {
        { target, _ ->
            (viewModel.markdownLinkTarget(target) as? MarkdownFileAssets.Target.Local)?.let { latestOpenFile(it.path) }
        }
    }
    val linkHandler = rememberChatLinkHandler(onOpenFile = openLocalPath)
    val loader = remember(context, viewModel) {
        ImageLoader.Builder(context)
            .components {
                add(WorkspacePreviewImageFetcher(viewModel::markdownImageDataUrl))
                add(SvgDecoder.Factory())
                // A picture the preview opens animates here too (P6w): GIF on 26/27, ImageDecoder's set on 28+.
                add(AnimatedImages.decoderFactory())
            }
            .networkCachePolicy(CachePolicy.DISABLED)
            .memoryCache(null)
            .diskCache(null)
            .build()
    }
    DisposableEffect(loader) { onDispose { loader.shutdown() } }
    val media = remember(viewModel, loader) {
        ChatMedia(
            imageLoader = loader,
            generatedImageUrl = { null },
            // The shared renderer routes relative images through this loader. Give
            // it a non-network URI; the same loader never sees absolute http(s) image URLs.
            hubMediaUrl = { source ->
                if (viewModel.markdownLinkTarget(source) is MarkdownFileAssets.Target.Local) {
                    Uri.Builder().scheme(WORKSPACE_IMAGE_SCHEME).authority(WORKSPACE_IMAGE_HOST)
                        .appendQueryParameter("src", source).build().toString()
                } else null
            },
        )
    }
    CompositionLocalProvider(LocalMarkdownLinkHandler provides linkHandler, LocalChatMedia provides media) {
        Markdown(text, modifier)
    }
}

/** A file-preview-only adapter; requests never go to Coil's network or Hub media loaders. */
internal class WorkspacePreviewImageFetcher(
    private val readDataUrl: suspend (String) -> String?,
) : Fetcher.Factory<Uri> {
    override fun create(data: Uri, options: Options, imageLoader: ImageLoader): Fetcher? {
        val source = workspacePreviewImageSource(data) ?: return null
        return object : Fetcher {
            override suspend fun fetch(): FetchResult? {
                val dataUrl = readDataUrl(source) ?: return null
                val header = dataUrl.substringBefore(',')
                if (!header.startsWith("data:image/") || !header.endsWith(";base64")) return null
                val bytes = try {
                    Base64.getDecoder().decode(dataUrl.substringAfter(',', ""))
                } catch (_: IllegalArgumentException) {
                    return null
                }
                if (bytes.isEmpty() || bytes.size > MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES) return null
                return SourceResult(
                    source = ImageSource(Buffer().write(bytes), options.context),
                    mimeType = header.removePrefix("data:").removeSuffix(";base64"),
                    dataSource = DataSource.MEMORY,
                )
            }
        }
    }
}

internal fun workspacePreviewImageSource(uri: Uri): String? =
    if (uri.scheme == WORKSPACE_IMAGE_SCHEME && uri.authority == WORKSPACE_IMAGE_HOST) {
        uri.getQueryParameter("src")?.takeIf { it.isNotBlank() }
    } else null
